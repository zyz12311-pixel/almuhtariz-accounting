import org.dom4j.*;
import org.dom4j.io.SAXReader;
import java.io.*;
import java.nio.charset.StandardCharsets;

// Reads a full signed UBL invoice on stdin, writes dom4j Node.asXML() of xades:SignedProperties to stdout.
// Replicates ZATCA SDK R3.4.8 SigningServiceImpl.populateSignedSignatureProperties serialization.
// No XPath (avoids jaxen dependency).
public class SignedPropsAsXml {
    static final String XADES = "http://uri.etsi.org/01903/v1.3.2#";

    static Element findSignedProps(Element root) {
        // depth-first search by localName + namespace URI
        java.util.ArrayDeque<Element> stack = new java.util.ArrayDeque<>();
        stack.push(root);
        while (!stack.isEmpty()) {
            Element e = stack.pop();
            if ("SignedProperties".equals(e.getName()) && XADES.equals(e.getNamespaceURI())) return e;
            java.util.List<?> kids = e.elements();
            for (Object o : kids) stack.push((Element) o);
        }
        return null;
    }

    public static void main(String[] a) throws Exception {
        byte[] xml = System.in.readAllBytes();
        if (xml.length == 0) throw new IllegalArgumentException("empty input");
        SAXReader reader = new SAXReader();
        Document d = reader.read(new ByteArrayInputStream(xml));
        Element sp = findSignedProps(d.getRootElement());
        if (sp == null) throw new IllegalArgumentException("SignedProperties not found");
        byte[] out = sp.asXML().getBytes(StandardCharsets.UTF_8);
        OutputStream os = System.out;
        os.write(out);
        os.flush();
    }
}