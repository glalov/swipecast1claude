"""Amazon SES SMTP password for the secret access key in F_AWS_SECRET_ACCESS_KEY (AWS's documented method).
Usage: ses-smtp-password.py <region>"""
import base64, hashlib, hmac, os, sys
k = ("AWS4" + os.environ["F_AWS_SECRET_ACCESS_KEY"]).encode()
for part in ("11111111", sys.argv[1], "ses", "aws4_request", "SendRawEmail"):
    k = hmac.new(k, part.encode(), hashlib.sha256).digest()
print(base64.b64encode(b"\x04" + k).decode())
