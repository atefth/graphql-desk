"""Short identifiers for private, size-bounded editor declarations."""

import base64
import hashlib


def symbol_key(data: bytes) -> str:
    """Encode 72 digest bits as an identifier suffix without folding characters."""
    digest = hashlib.sha256(data).digest()[:9]
    token = base64.urlsafe_b64encode(digest).decode("ascii")
    return token.replace("_", "_0").replace("-", "_1")
