import org.dom4j.*;
import org.dom4j.io.SAXReader;
import java.io.*;
import java.nio.charset.StandardCharsets;

// Reads a full signed UBL invoice on stdin, writes dom4j Node.asXML() of xades:SignedProperties to stdout.
// Uses the SAME XPath as VerifyXades/SignedPropsDom4j for byte-exact parity (ZATCA SDK R3.4.8).
public class SignedPropsAsXml {
    public static void main(String[] a) throws Exception {
        byte[] xml = System.in.readAllBytes();
        if (xml.length == 0) throw new IllegalArgumentException("empty input");
        SAXReader reader = new SAXReader();
        Document d = reader.read(new ByteArrayInputStream(xml));
        java.util.Map<String,String> ns = new java.util.HashMap<>();
        ns.put("ext","urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2");
        ns.put("sig","urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2");
        ns.put("sac","urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2");
        ns.put("ds","http://www.w3.org/2000/09/xmldsig#");
        ns.put("xades","http://uri.etsi.org/01903/v1.3.2#");
        String xp = "/Invoice/ext:UBLExtensions/ext:UBLExtension/ext:ExtensionContent/sig:UBLDocumentSignatures/sac:SignatureInformation/ds:Signature/ds:Object/xades:QualifyingProperties/xades:SignedProperties";
        XPath x = DocumentHelper.createXPath(xp);
        x.setNamespaceURIs(ns);
        Node node = x.selectSingleNode(d);
        if (node == null) throw new IllegalArgumentException("SignedProperties not found");
        byte[] out = node.asXML().getBytes(StandardCharsets.UTF_8);
        OutputStream os = System.out;
        os.write(out);
        os.flush();
    }
}