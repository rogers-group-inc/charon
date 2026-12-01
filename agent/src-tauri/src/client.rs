//! Pinned HTTP client.
//!
//! The agent verifies the server by its leaf-cert SHA-256 pin — NOT by the
//! system root store. We install a custom rustls ServerCertVerifier that
//! accepts the connection iff the presented leaf cert's SHA-256 is in the
//! configured pin set (canonical ∪ staged, for dual-pin rotation).
//!
//! The pin replaces chain-of-trust validation only. The handshake signature is
//! still verified against the pinned leaf's public key, so a peer that merely
//! replays the (public) pinned certificate without its private key is refused.
//!
//! The rustls ClientConfig is built here with an explicit crypto provider
//! (aws-lc-rs) and handed to reqwest preconfigured, so reqwest's own root
//! store / platform verifier is never consulted. PQC-hybrid KEX
//! (X25519MLKEM768) is negotiated by the provider when available; pinning the
//! leaf SHA-256 is unaffected by PQC.

use reqwest::Client;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};

/// Building the pinned client failed (TLS config or reqwest builder).
#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("TLS configuration: {0}")]
    Tls(#[from] rustls::Error),
    #[error("HTTP client: {0}")]
    Http(#[from] reqwest::Error),
}

#[derive(Debug)]
struct PinnedVerifier {
    pins: Vec<String>,
    provider: Arc<CryptoProvider>,
    /// The leaf fingerprint the last accepted handshake presented (lowercase hex).
    observed: Arc<Mutex<Option<String>>>,
}

impl PinnedVerifier {
    fn leaf_matches(&self, end_entity: &CertificateDer<'_>) -> bool {
        let mut hasher = Sha256::new();
        hasher.update(end_entity.as_ref());
        let fp = hex::encode(hasher.finalize());
        let ok = self.pins.iter().any(|p| p.eq_ignore_ascii_case(&fp));
        if ok {
            if let Ok(mut o) = self.observed.lock() {
                *o = Some(fp);
            }
        }
        ok
    }
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if self.pins.is_empty() {
            return Err(rustls::Error::General("no server cert pin configured; refusing unpinned TLS".into()));
        }
        if self.leaf_matches(end_entity) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("server leaf-cert pin mismatch".into()))
        }
    }

    // The pin is the trust decision for the certificate; the handshake
    // signature must still prove the peer holds that certificate's key.
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

/// Build a reqwest client that trusts ONLY the given leaf-cert pins. An empty
/// pin set trusts nothing: every TLS handshake is refused (there is no
/// system-root fallback). Callers hold pins once enrolled or preseeded.
pub fn pinned_client(pins: &[String]) -> Result<Client, ClientError> {
    Ok(pinned_client_observed(pins)?.0)
}

/// A strictly pinned client plus the slot that records the leaf fingerprint
/// the last accepted handshake presented. The preseed enrollment reports it to
/// the server, which refuses one that is not an agent pin.
pub fn pinned_client_observed(pins: &[String]) -> Result<(Client, Arc<Mutex<Option<String>>>), ClientError> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let observed = Arc::new(Mutex::new(None));
    let verifier = Arc::new(PinnedVerifier { pins: pins.to_vec(), provider: provider.clone(), observed: observed.clone() });
    let tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Ok((Client::builder().tls_backend_preconfigured(tls).build()?, observed))
}

#[cfg(test)]
mod tests {
    //! Each test runs a local TLS server on 127.0.0.1 and points the pinned
    //! client at it.

    use super::*;
    use rustls::pki_types::PrivateKeyDer;
    use rustls::server::{ClientHello, ResolvesServerCert};
    use rustls::sign::CertifiedKey;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    struct Minted {
        der: CertificateDer<'static>,
        key: PrivateKeyDer<'static>,
    }

    fn mint(cn: &str) -> Minted {
        let ck = rcgen::generate_simple_self_signed(vec![cn.to_string()]).expect("mint cert");
        Minted {
            der: ck.cert.der().clone(),
            key: PrivateKeyDer::Pkcs8(ck.signing_key.serialize_der().into()),
        }
    }

    fn pin_of(der: &CertificateDer<'_>) -> String {
        hex::encode(Sha256::digest(der.as_ref()))
    }

    /// Presents `cert` but signs the handshake with `signing_key` — when they
    /// differ, this is a peer that copied a public cert without its key.
    #[derive(Debug)]
    struct FixedResolver(Arc<CertifiedKey>);
    impl ResolvesServerCert for FixedResolver {
        fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
            Some(self.0.clone())
        }
    }

    /// Serve one HTTP response per connection until the test ends; returns the URL.
    async fn serve(cert: CertificateDer<'static>, signing_key: PrivateKeyDer<'static>) -> String {
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let signer = provider.key_provider.load_private_key(signing_key).expect("load key");
        let ck = Arc::new(CertifiedKey::new(vec![cert], signer));
        let cfg = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(FixedResolver(ck)));
        let acceptor = TlsAcceptor::from(Arc::new(cfg));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((tcp, _)) = listener.accept().await else { return };
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(mut tls) = acceptor.accept(tcp).await {
                        let mut buf = [0u8; 2048];
                        let _ = tls.read(&mut buf).await;
                        let _ = tls
                            .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok")
                            .await;
                        let _ = tls.shutdown().await;
                    }
                });
            }
        });
        format!("https://{addr}/")
    }

    #[tokio::test]
    async fn accepts_the_pinned_leaf_and_records_it() {
        let a = mint("charon-pin-test-a");
        let pin = pin_of(&a.der);
        let url = serve(a.der, a.key).await;
        let (http, observed) = pinned_client_observed(&[pin.to_uppercase()]).unwrap();
        let body = http.get(&url).send().await.expect("pinned handshake").text().await.unwrap();
        assert_eq!(body, "ok");
        assert_eq!(observed.lock().unwrap().as_deref(), Some(pin.as_str()));
    }

    #[tokio::test]
    async fn accepts_any_pin_in_the_set() {
        let a = mint("charon-pin-test-a");
        let b = mint("charon-pin-test-b");
        let url = serve(b.der.clone(), b.key).await;
        let http = pinned_client(&[pin_of(&a.der), pin_of(&b.der)]).unwrap();
        assert!(http.get(&url).send().await.is_ok());
    }

    #[tokio::test]
    async fn refuses_a_leaf_that_is_not_pinned() {
        let a = mint("charon-pin-test-a");
        let b = mint("charon-pin-test-b");
        let url = serve(b.der, b.key).await;
        let (http, observed) = pinned_client_observed(&[pin_of(&a.der)]).unwrap();
        assert!(http.get(&url).send().await.is_err());
        assert!(observed.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn refuses_the_pinned_cert_without_its_private_key() {
        let a = mint("charon-pin-test-a");
        let attacker = mint("charon-pin-test-attacker");
        let url = serve(a.der.clone(), attacker.key).await;
        let http = pinned_client(&[pin_of(&a.der)]).unwrap();
        assert!(http.get(&url).send().await.is_err(), "a replayed pinned cert must not pass");
    }

    #[tokio::test]
    async fn an_empty_pin_set_trusts_nothing() {
        let a = mint("charon-pin-test-a");
        let url = serve(a.der, a.key).await;
        let http = pinned_client(&[]).unwrap();
        assert!(http.get(&url).send().await.is_err());
    }
}
