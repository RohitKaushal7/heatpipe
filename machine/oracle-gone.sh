#!/bin/sh
# Has Oracle delete this machine and its disk, or if it may not, stop it. One that only switches itself off goes on being billed as if
# it were on; one that Oracle has stopped costs no more than its disk.
#
# It asks under the machine's own name, which Oracle proves with a certificate, and a rule of the account's lets a machine do that to
# itself and to no other. Only off.sh calls this, and by then it knows from Oracle that heatpipe made this machine.
set -eu
META=http://169.254.169.254/opc/v2
umask 077
dir=$(mktemp -d /run/heatpipe-gone.XXXXXX)
trap 'rm -r "$dir"' EXIT
cd "$dir"

meta() { curl -fsS -m 5 -H "Authorization: Bearer Oracle" "$META/$1"; }
bare() { grep -v -- ----- "$1" | tr -d '\n'; }
signature() { openssl dgst -sha256 -sign "$1" | base64 -w0; } # of what comes in, with this key

meta identity/cert.pem > cert
meta identity/key.pem > key
meta identity/intermediate.pem > between
id=$(meta instance/id)
region=$(meta instance/canonicalRegionName)
realm=$(meta instance/regionInfo/realmDomainComponent)
login=${HEATPIPE_OCI_API:-https://auth.$region.$realm}
api=${HEATPIPE_OCI_API:-https://iaas.$region.$realm}

# The certificate is good for a token, which is good for an hour and a key that is made here.
openssl genrsa -out own 2048 2> /dev/null
openssl rsa -in own -pubout -out public 2> /dev/null
printf '{"certificate":"%s","publicKey":"%s","intermediateCertificates":["%s"]}' "$(bare cert)" "$(bare public)" "$(bare between)" > body
tenancy=$(openssl x509 -in cert -noout -subject -nameopt multiline | sed -n 's/.*opc-\(tenant\|identity\):\([^ ,/+]*\).*/\2/p' | head -1)
print=$(openssl x509 -in cert -noout -fingerprint -sha1 | cut -d= -f2)
now=$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S GMT')
sum=$(openssl dgst -sha256 -binary body | base64 -w0)
size=$(wc -c < body)
sig=$(printf 'date: %s\n(request-target): post /v1/x509\ncontent-length: %s\ncontent-type: application/json\nx-content-sha256: %s' "$now" "$size" "$sum" | signature key)
curl -fsS -m 20 --retry 3 -X POST "$login/v1/x509" --data-binary @body -H "date: $now" -H "content-type: application/json" -H "x-content-sha256: $sum" \
  -H "Authorization: Signature version=\"1\",keyId=\"$tenancy/fed-x509/$print\",algorithm=\"rsa-sha256\",headers=\"date (request-target) content-length content-type x-content-sha256\",signature=\"$sig\"" > token
token=$(sed -n 's/.*"token" *: *"\([^"]*\)".*/\1/p' token)

host=$(printf %s "$api" | sed 's,^[a-z]*://,,')
none=$(printf '' | openssl dgst -sha256 -binary | base64 -w0)
ask() { # method, path. Nothing is sent with it, which has to be signed too
  now=$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S GMT')
  verb=$(printf %s "$1" | tr A-Z a-z)
  sig=$(printf 'date: %s\n(request-target): %s %s\nhost: %s\ncontent-length: 0\ncontent-type: application/json\nx-content-sha256: %s' "$now" "$verb" "$2" "$host" "$none" | signature own)
  curl -fsS -m 20 --retry 3 -o /dev/null -X "$1" "$api$2" -H "date: $now" -H "content-length: 0" -H "content-type: application/json" -H "x-content-sha256: $none" \
    -H "Authorization: Signature version=\"1\",keyId=\"ST\$$token\",algorithm=\"rsa-sha256\",headers=\"date (request-target) host content-length content-type x-content-sha256\",signature=\"$sig\""
}
ask DELETE "/20160918/instances/$id?preserveBootVolume=false" || ask POST "/20160918/instances/$id?action=STOP"
