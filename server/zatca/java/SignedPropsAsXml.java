import org.dom4j.*;
import org.dom4j.io.SAXReader;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

public class SignedPropsAsXml {
    public static void main(String[] args) throws Exception {
        SAXReader reader = new SAXReader();
        Document doc = reader.read(new File(args[0]));
        Map<String,String> ns = new HashMap<>();
        ns.put("ext","urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2");
        ns.put("sig","urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2");
        ns.put("sac","urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2");
        ns.put("ds","http://www.w3.org/2000/09/xmldsig#");
        ns.put("xades","http://uri.etsi.org/01903/v1.3.2#");
        String xpath = "/Invoice/ext:UBLExtensions/ext:UBLExtension/ext:ExtensionContent/sig:UBLDocumentSignatures/sac:SignatureInformation/ds:Signature/ds:Object/xades:QualifyingProperties/xades:SignedProperties";
        XPath xp = DocumentHelper.createXPath(xpath);
        xp.setNamespaceURIs(ns);
        Node node = xp.selectSingleNode(doc);
        if (node == null) throw new IllegalArgumentException("SignedProperties not found");
        byte[] out = node.asXML().getBytes(StandardCharsets.UTF_8);
        OutputStream os = System.out;
        os.write(out);
        os.flush();
    }
}