import java.io.ByteArrayInputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.Security;
import java.security.Signature;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import org.apache.xml.security.Init;
import org.apache.xml.security.c14n.Canonicalizer;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

public final class VerifyXades {
  private static final String DS = "http://www.w3.org/2000/09/xmldsig#";
  private static final String XADES = "http://uri.etsi.org/01903/v1.3.2#";
  private static final String UBL_EXT = "urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2";
  private static final String UBL_CAC = "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2";
  private static final String UBL_CBC = "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2";
  private static final String UBL_INVOICE = "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2";

  private VerifyXades() {}

  private static Document parse(byte[] xml) throws Exception {
    DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
    factory.setNamespaceAware(true);
    factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
    factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
    factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
    factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
    factory.setXIncludeAware(false);
    factory.setExpandEntityReferences(false);
    factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
    factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
    return factory.newDocumentBuilder().parse(new ByteArrayInputStream(xml));
  }

  private static void removeElements(Document document, String namespace, String localName) {
    NodeList elements = document.getElementsByTagNameNS(namespace, localName);
    for (int index = elements.getLength() - 1; index >= 0; index--) {
      Node element = elements.item(index);
      element.getParentNode().removeChild(element);
    }
  }

  private static boolean isQrReference(Element reference) {
    for (Node child = reference.getFirstChild(); child != null; child = child.getNextSibling()) {
      if (child instanceof Element) {
        Element element = (Element) child;
        if (UBL_CBC.equals(element.getNamespaceURI()) &&
            "ID".equals(element.getLocalName()) &&
            "QR".equals(element.getTextContent().trim())) {
          return true;
        }
      }
    }
    return false;
  }

  private static void removeQrReferences(Document document) {
    NodeList references = document.getElementsByTagNameNS(UBL_CAC, "AdditionalDocumentReference");
    for (int index = references.getLength() - 1; index >= 0; index--) {
      Element reference = (Element) references.item(index);
      if (isQrReference(reference)) reference.getParentNode().removeChild(reference);
    }
  }

  private static Document applyInvoiceTransforms(Document document) {
    try {
      DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
      factory.setNamespaceAware(true);
      factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
      factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
      factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
      factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
      factory.setXIncludeAware(false);
      factory.setExpandEntityReferences(false);
      factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
      factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
      javax.xml.transform.TransformerFactory tf = javax.xml.transform.TransformerFactory.newInstance();
      java.io.ByteArrayOutputStream baos = new java.io.ByteArrayOutputStream();
      tf.newTransformer().transform(new javax.xml.transform.dom.DOMSource(document),
                                    new javax.xml.transform.stream.StreamResult(baos));
      return factory.newDocumentBuilder().parse(new ByteArrayInputStream(baos.toByteArray()));
    } catch (Exception e) {
      throw new RuntimeException(e);
    }
  }

  private static byte[] canonicalizeAndHash(Element element) throws Exception {
    Canonicalizer canonicalizer = Canonicalizer.getInstance(Canonicalizer.ALGO_ID_C14N11_OMIT_COMMENTS);
    canonicalizer.setSecureValidation(true);
    byte[] canonical = canonicalizer.canonicalizeSubtree(element);
    return MessageDigest.getInstance("SHA-256").digest(canonical);
  }

  private static byte[] canonicalizeSignedPropertiesFromDocument(Document document) throws Exception {
    NodeList nodes = document.getElementsByTagNameNS(XADES, "SignedProperties");
    if (nodes.getLength() != 1) throw new IllegalArgumentException("Expected exactly one SignedProperties");
    Element target = (Element) nodes.item(0);
    Canonicalizer canonicalizer = Canonicalizer.getInstance(Canonicalizer.ALGO_ID_C14N11_OMIT_COMMENTS);
    canonicalizer.setSecureValidation(true);
    byte[] canonical = canonicalizer.canonicalizeSubtree(target);
    return MessageDigest.getInstance("SHA-256").digest(canonical);
  }

  private static byte[] canonicalizeInvoiceAndHash(Document originalDocument) throws Exception {
    DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
    factory.setNamespaceAware(true);
    factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
    factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
    factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
    factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
    factory.setXIncludeAware(false);
    factory.setExpandEntityReferences(false);
    factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
    factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
    try {
      javax.xml.transform.TransformerFactory tf = javax.xml.transform.TransformerFactory.newInstance();
      java.io.ByteArrayOutputStream baos = new java.io.ByteArrayOutputStream();
      tf.newTransformer().transform(new javax.xml.transform.dom.DOMSource(originalDocument),
                                    new javax.xml.transform.stream.StreamResult(baos));
      Document document = factory.newDocumentBuilder().parse(new ByteArrayInputStream(baos.toByteArray()));
      removeElements(document, UBL_EXT, "UBLExtensions");
      removeElements(document, UBL_CAC, "Signature");
      removeQrReferences(document);
      Canonicalizer canonicalizer = Canonicalizer.getInstance(Canonicalizer.ALGO_ID_C14N11_OMIT_COMMENTS);
      canonicalizer.setSecureValidation(true);
      byte[] canonical = canonicalizer.canonicalizeSubtree(document);
      return MessageDigest.getInstance("SHA-256").digest(canonical);
    } catch (Exception e) {
      throw new RuntimeException(e);
    }
  }

  private static X509Certificate certificate(Element signature) throws Exception {
    NodeList certificates = signature.getElementsByTagNameNS(DS, "X509Certificate");
    if (certificates.getLength() != 1) throw new IllegalArgumentException("Expected exactly one embedded signing certificate");
    byte[] der = Base64.getMimeDecoder().decode(certificates.item(0).getTextContent());
    return (X509Certificate) CertificateFactory.getInstance("X.509")
        .generateCertificate(new ByteArrayInputStream(der));
  }

  public static void main(String[] args) throws Exception {
    if (args.length != 1) throw new IllegalArgumentException("Usage: VerifyXades signed-invoice.xml");
    Security.addProvider(new BouncyCastleProvider());
    Init.init();
    byte[] xmlBytes = Files.readAllBytes(Path.of(args[0]));
    Document document = parse(xmlBytes);

    NodeList signatures = document.getElementsByTagNameNS(DS, "Signature");
    if (signatures.getLength() != 1) throw new IllegalArgumentException("Expected exactly one XML Signature");
    Element signatureElement = (Element) signatures.item(0);
    X509Certificate certificate = certificate(signatureElement);

    NodeList signedProperties = signatureElement.getElementsByTagNameNS(XADES, "SignedProperties");
    if (signedProperties.getLength() != 1) throw new IllegalArgumentException("Expected exactly one XAdES SignedProperties element");
    Element signedPropertiesElement = (Element) signedProperties.item(0);

    NodeList signedInfoNodes = signatureElement.getElementsByTagNameNS(DS, "SignedInfo");
    if (signedInfoNodes.getLength() != 1) throw new IllegalArgumentException("Expected exactly one SignedInfo element");
    Element signedInfoElement = (Element) signedInfoNodes.item(0);

    Canonicalizer signedInfoCanonicalizer = Canonicalizer.getInstance(Canonicalizer.ALGO_ID_C14N11_OMIT_COMMENTS);
    signedInfoCanonicalizer.setSecureValidation(true);
    byte[] signedInfoCanonical = signedInfoCanonicalizer.canonicalizeSubtree(signedInfoElement);
    byte[] signedInfoCanonicalSha256 = MessageDigest.getInstance("SHA-256").digest(signedInfoCanonical);

    NodeList signatureValues = signatureElement.getElementsByTagNameNS(DS, "SignatureValue");
    if (signatureValues.getLength() != 1) throw new IllegalArgumentException("Expected exactly one SignatureValue");
    byte[] signatureBytes = Base64.getMimeDecoder().decode(signatureValues.item(0).getTextContent());
    Signature verifier = Signature.getInstance("SHA256withECDSA", "BC");
    verifier.initVerify(certificate.getPublicKey());
    verifier.update(signedInfoCanonical);
    boolean signatureValueValid = verifier.verify(signatureBytes);

    List<String> referenceResults = new ArrayList<>();
    boolean referencesValid = true;
    byte[] invoiceDigest = null;

    NodeList references = signedInfoElement.getElementsByTagNameNS(DS, "Reference");
    for (int i = 0; i < references.getLength(); i++) {
      Element reference = (Element) references.item(i);
      String uri = reference.getAttribute("URI");
      NodeList digestValueNodes = reference.getElementsByTagNameNS(DS, "DigestValue");
      if (digestValueNodes.getLength() != 1) throw new IllegalArgumentException("Expected exactly one DigestValue per Reference");
      byte[] expectedDigest = Base64.getMimeDecoder().decode(digestValueNodes.item(0).getTextContent());

      byte[] calculatedDigest;
      if ("".equals(uri)) {
        calculatedDigest = canonicalizeInvoiceAndHash(document);
        invoiceDigest = calculatedDigest;
      } else if ("#xadesSignedProperties".equals(uri)) {
        calculatedDigest = canonicalizeSignedPropertiesFromDocument(document);
      } else {
        throw new IllegalArgumentException("External or unexpected XMLDSig reference is not allowed: " + uri);
      }

      boolean referenceValid = java.util.Arrays.equals(expectedDigest, calculatedDigest);
      referencesValid &= referenceValid;
      referenceResults.add("{\"uri\":\"" + uri + "\",\"valid\":" + referenceValid +
          ",\"expectedDigest\":\"" + Base64.getEncoder().encodeToString(expectedDigest) +
          "\",\"calculatedDigest\":\"" + Base64.getEncoder().encodeToString(calculatedDigest) + "\"}");
    }

    boolean valid = signatureValueValid && referencesValid;
    // Report the SDK convention separately. This result cannot satisfy strict SignedInfo verification.
    boolean invoiceDigestSignatureValid = false;
    boolean hashedInvoiceDigestSignatureValid = false;
    if (invoiceDigest != null) {
      Signature digestVerifier = Signature.getInstance("NONEwithECDSA", "BC");
      digestVerifier.initVerify(certificate.getPublicKey());
      digestVerifier.update(invoiceDigest);
      invoiceDigestSignatureValid = digestVerifier.verify(signatureBytes);
      Signature hashedDigestVerifier = Signature.getInstance("SHA256withECDSA", "BC");
      hashedDigestVerifier.initVerify(certificate.getPublicKey());
      hashedDigestVerifier.update(invoiceDigest);
      hashedInvoiceDigestSignatureValid = hashedDigestVerifier.verify(signatureBytes);
    }
    System.out.println("{\"signatureValueValid\":" + signatureValueValid +
        ",\"invoiceDigestSignatureValid\":" + invoiceDigestSignatureValid +
        ",\"hashedInvoiceDigestSignatureValid\":" + hashedInvoiceDigestSignatureValid +
        ",\"signedInfoCanonicalSha256\":\"" + Base64.getEncoder().encodeToString(signedInfoCanonicalSha256) + "\"" +
        ",\"referencesValid\":" + referencesValid + ",\"references\":[" +
        String.join(",", referenceResults) + "],\"valid\":" + valid + "}");
    if (!valid) System.exit(1);
  }
}
