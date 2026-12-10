import java.io.ByteArrayInputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SignatureException;
import java.security.cert.CertPathBuilder;
import java.security.cert.CertPathBuilderException;
import java.security.cert.CertStore;
import java.security.cert.CertificateFactory;
import java.security.cert.CollectionCertStoreParameters;
import java.security.cert.PKIXBuilderParameters;
import java.security.cert.PKIXCertPathBuilderResult;
import java.security.cert.TrustAnchor;
import java.security.cert.X509CRL;
import java.security.cert.X509CertSelector;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Date;
import java.util.Locale;
import java.util.HashSet;

public final class CheckDiagnosticCrl {
  public static void main(String[] args) throws Exception {
    CertificateFactory factory = CertificateFactory.getInstance("X.509");
    if (args.length == 4 && "--trust".equals(args[0])) {
      trust(factory, args[1], args[2], args[3]);
      return;
    }
    X509Certificate issuer = (X509Certificate) factory.generateCertificate(open(args[0], 65536));
    X509Certificate leaf = (X509Certificate) factory.generateCertificate(new ByteArrayInputStream(
        Base64.getDecoder().decode(System.getenv("ZATCA_DIAGNOSTICS_LEAF"))));
    X509CRL crl;
    try (var file = open(args[1], 16 * 1024 * 1024)) {
      crl = (X509CRL) factory.generateCRL(file);
    } catch (Exception exception) {
      System.out.println("CRL_FORMAT");
      return;
    }
    String state = check(issuer, leaf, crl, Instant.now());
    System.out.println(state);
    System.out.println(crl.getThisUpdate().toInstant());
    if (crl.getNextUpdate() != null) System.out.println(crl.getNextUpdate().toInstant());
  }

  private static void trust(CertificateFactory factory, String issuerFile, String rootsFile, String chainFile) throws Exception {
    X509Certificate target = (X509Certificate) factory.generateCertificate(open(issuerFile, 65536));
    var roots = new HashSet<TrustAnchor>();
    for (var certificate : factory.generateCertificates(open(rootsFile, 4 * 1024 * 1024))) {
      var root = (X509Certificate) certificate;
      if (root.getBasicConstraints() < 0) continue;
      try { root.checkValidity(); } catch (java.security.cert.CertificateException exception) { continue; }
      roots.add(new TrustAnchor(root, null));
    }
    if (roots.isEmpty()) { System.out.println("ISSUER_UNTRUSTED"); return; }
    var chain = factory.generateCertificates(open(chainFile, 4 * 1024 * 1024));
    var selector = new X509CertSelector();
    selector.setCertificate(target);
    var parameters = new PKIXBuilderParameters(roots, selector);
    parameters.setRevocationEnabled(false);
    parameters.setMaxPathLength(6);
    parameters.addCertStore(CertStore.getInstance("Collection", new CollectionCertStoreParameters(chain)));
    try {
      var result = (PKIXCertPathBuilderResult) CertPathBuilder.getInstance("PKIX").build(parameters);
      System.out.println("ISSUER_TRUSTED");
      var verified = result.getCertPath().getCertificates();
      for (int i = 1; i < verified.size(); i++) System.out.println(Base64.getEncoder().encodeToString(verified.get(i).getEncoded()));
    } catch (CertPathBuilderException exception) {
      System.out.println("ISSUER_UNTRUSTED");
    }
  }

  private static ByteArrayInputStream open(String value, int limit) throws Exception {
    Path path = Path.of(value);
    if (!path.isAbsolute()) throw new IllegalArgumentException();
    try (var stream = Files.newInputStream(path)) {
      byte[] data = stream.readNBytes(limit + 1);
      if (data.length == 0 || data.length > limit) throw new IllegalArgumentException();
      return new ByteArrayInputStream(data);
    }
  }

  private static String check(X509Certificate issuer, X509Certificate leaf, X509CRL crl, Instant now) throws Exception {
    if (!crl.getIssuerX500Principal().equals(issuer.getSubjectX500Principal())) return "CRL_ISSUER";
    boolean[] usage = issuer.getKeyUsage();
    if (usage == null || usage.length < 7 || !usage[5] || !usage[6]) return "CRL_KEY_USAGE";
    if (crl.hasUnsupportedCriticalExtension() || crl.getExtensionValue("2.5.29.27") != null ||
        crl.getExtensionValue("2.5.29.28") != null || crl.getExtensionValue("2.5.29.46") != null) return "CRL_SCOPE";
    if (!crl.getSigAlgName().toUpperCase(Locale.ROOT).matches("SHA(256|384|512)WITH(RSA|ECDSA)")) return "CRL_ALGORITHM";
    try {
      crl.verify(issuer.getPublicKey());
    } catch (SignatureException exception) {
      return "CRL_SIGNATURE";
    }
    Instant issued = crl.getThisUpdate().toInstant();
    Date next = crl.getNextUpdate();
    if (next == null || !issued.isBefore(next.toInstant())) return "CRL_MISSING_VALIDITY";
    if (issued.isAfter(now)) return "CRL_FUTURE";
    if (!now.isBefore(next.toInstant()) || !now.isBefore(issued.plus(Duration.ofDays(7)))) return "CRL_EXPIRED";
    return crl.getRevokedCertificate(leaf) == null ? "CRL_CURRENT" : "CRL_REVOKED";
  }
}
