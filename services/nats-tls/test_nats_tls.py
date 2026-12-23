import pytest

from nats_tls import nats_tls_options

ALL = {
    "NATS_TLS_CA_FILE": "/missing/ca.pem",
    "NATS_TLS_CERT_FILE": "/missing/cert.pem",
    "NATS_TLS_KEY_FILE": "/missing/key.pem",
}


def test_unset_is_plaintext():
    assert nats_tls_options({}) == {}
    assert nats_tls_options({"NATS_TLS_CA_FILE": ""}) == {}


@pytest.mark.parametrize("name", list(ALL))
def test_partial_is_an_error(name):
    with pytest.raises(ValueError, match=f"nats_tls_incomplete:{name}$"):
        nats_tls_options({**ALL, name: ""})


def test_missing_file_is_an_error():
    with pytest.raises(FileNotFoundError):
        nats_tls_options(ALL)
