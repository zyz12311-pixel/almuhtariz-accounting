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
      X509Certificate issuer;
      X509CRL crl;
      try (InputStream ca = open(args[0], 65536); InputStream list = open(args[1], 16 * 1024 * 1024)) {
        issuer = (X509Certificate) factory.generateCertificate(ca);
        crl = (X509CRL) factory.generateCRL(list);
      }
      Instant now = Instant.now();
      if (args.length == 3 && ("--inspect".equals(args[2]) || "--inspect-previous".equals(args[2]))) {
        if (validIssuerCrl(issuer, crl, now, "--inspect".equals(args[2]))) {
          System.out.println(crl.getThisUpdate().toInstant());
          return;
        }
        System.out.println("unknown");
        return;
      }
      byte[] der = Base64.getDecoder().decode(System.getenv("ZATCA_CRL_LEAF"));
      X509Certificate leaf = (X509Certificate) factory.generateCertificate(new ByteArrayInputStream(der));
      String state = check(leaf, issuer, crl, now);
      System.out.println("stale".equals(state) && args.length != 3 ? "unknown" : state);
      if ("valid".equals(state) && args.length == 3 && "--evidence".equals(args[2])) {
        Instant until = crl.getNextUpdate().toInstant();
        for (Instant limit : new Instant[] { crl.getThisUpdate().toInstant().plus(MAX_AGE),
            issuer.getNotAfter().toInstant(), leaf.getNotAfter().toInstant() }) {
          if (limit.isBefore(until)) until = limit;
        }
        System.out.println(until);
      }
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
    if (leaf.getBasicConstraints() >= 0 || !leaf.getIssuerX500Principal().equals(issuer.getSubjectX500Principal()) ||
        !validIssuerCrl(issuer, crl, now, false)) return "unknown";
    leaf.verify(issuer.getPublicKey());
    if (!now.isBefore(crl.getNextUpdate().toInstant()) ||
        !now.isBefore(crl.getThisUpdate().toInstant().plus(MAX_AGE))) return "stale";
    return crl.getRevokedCertificate(leaf) == null ? "valid" : "revoked";
  }

  private static boolean validIssuerCrl(X509Certificate issuer, X509CRL crl, Instant now, boolean requireFresh) throws Exception {
    issuer.checkValidity(Date.from(now));
    boolean[] usage = issuer.getKeyUsage();
    if (issuer.getBasicConstraints() < 0 || usage == null ||
        usage.length < 7 || !usage[5] || !usage[6] ||
        !crl.getIssuerX500Principal().equals(issuer.getSubjectX500Principal())) return false;

    // Only a complete direct CRL can establish the absence of this serial without scope processing.
    if (crl.hasUnsupportedCriticalExtension() || crl.getExtensionValue("2.5.29.27") != null ||
        crl.getExtensionValue("2.5.29.28") != null || crl.getExtensionValue("2.5.29.46") != null ||
        !crl.getSigAlgName().toUpperCase(Locale.ROOT).matches("SHA(256|384|512)WITH(RSA|ECDSA)")) return false;
    crl.verify(issuer.getPublicKey());
    Instant issued = crl.getThisUpdate().toInstant();
    Date next = crl.getNextUpdate();
    return !issued.isAfter(now) && next != null && issued.isBefore(next.toInstant()) &&
        (!requireFresh || (now.isBefore(next.toInstant()) && now.isBefore(issued.plus(MAX_AGE))));
  }
}
