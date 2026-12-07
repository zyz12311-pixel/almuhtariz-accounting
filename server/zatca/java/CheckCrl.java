import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.cert.X509CRL;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Date;
import java.util.Locale;

public final class CheckCrl {
  private static final Duration MAX_AGE = Duration.ofDays(7);

  public static void main(String[] args) {
    try {
      CertificateFactory factory = CertificateFactory.getInstance("X.509");
      byte[] der = Base64.getDecoder().decode(System.getenv("ZATCA_CRL_LEAF"));
      X509Certificate leaf = (X509Certificate) factory.generateCertificate(new ByteArrayInputStream(der));
      X509Certificate issuer;
      X509CRL crl;
      try (InputStream ca = open(args[0], 65536); InputStream list = open(args[1], 16 * 1024 * 1024)) {
        issuer = (X509Certificate) factory.generateCertificate(ca);
        crl = (X509CRL) factory.generateCRL(list);
      }
      System.out.println(check(leaf, issuer, crl, Instant.now()));
    } catch (Exception e) {
      System.out.println("unknown");
    }
  }

  private static InputStream open(String filename, int maximum) throws Exception {
    Path file = Path.of(filename);
    if (!file.isAbsolute()) throw new IllegalArgumentException("Absolute path required");
    try (InputStream stream = Files.newInputStream(file)) {
      byte[] bytes = stream.readNBytes(maximum + 1);
      if (bytes.length == 0 || bytes.length > maximum) throw new IllegalArgumentException("Invalid input length");
      return new ByteArrayInputStream(bytes);
    }
  }

  static String check(X509Certificate leaf, X509Certificate issuer, X509CRL crl, Instant now) throws Exception {
    if (!now.isBefore(leaf.getNotAfter().toInstant())) return "expired";
    leaf.checkValidity(Date.from(now));
    issuer.checkValidity(Date.from(now));
    boolean[] usage = issuer.getKeyUsage();
    if (leaf.getBasicConstraints() >= 0 || issuer.getBasicConstraints() < 0 || usage == null ||
        usage.length < 7 || !usage[5] || !usage[6] ||
        !leaf.getIssuerX500Principal().equals(issuer.getSubjectX500Principal()) ||
        !crl.getIssuerX500Principal().equals(issuer.getSubjectX500Principal())) return "unknown";

    leaf.verify(issuer.getPublicKey());
    // Only a complete direct CRL can establish the absence of this serial without scope processing.
    if (crl.hasUnsupportedCriticalExtension() || crl.getExtensionValue("2.5.29.27") != null ||
        crl.getExtensionValue("2.5.29.28") != null || crl.getExtensionValue("2.5.29.46") != null ||
        !crl.getSigAlgName().toUpperCase(Locale.ROOT).matches("SHA(256|384|512)WITH(RSA|ECDSA)")) return "unknown";
    crl.verify(issuer.getPublicKey());
    Instant issued = crl.getThisUpdate().toInstant();
    Date next = crl.getNextUpdate();
    if (issued.isAfter(now) || next == null || !issued.isBefore(next.toInstant()) ||
        !now.isBefore(next.toInstant()) || !now.isBefore(issued.plus(MAX_AGE))) return "unknown";
    return crl.getRevokedCertificate(leaf) == null ? "valid" : "revoked";
  }
}
