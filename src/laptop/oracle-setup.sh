# Lets heatpipe on your laptop work in a compartment of its own, and nowhere else. It creates no machine and costs nothing. You can
# paste it again: what is there already is kept.
set -eu
T=${OCI_TENANCY:?paste this into Oracle Cloud Shell}
KEY='@KEY@'
FP=@FINGERPRINT@
SAID=$(mktemp)
# Oracle takes a moment to know what was just made. Anything else that fails stops all of it, so that nothing is made twice.
try() {
  for i in 1 2 3 4 5 6 7 8; do
    R=$(oci "$@" </dev/null 2>"$SAID") && return 0
    grep -Eq 'NotAuth|IncorrectState|TooMany|"status": 5|timed out' "$SAID" || break
    echo "   Oracle isn't ready yet, trying again" >&2
    sleep "${WAIT:-10}"
  done
  cat "$SAID" >&2
  echo "Stopped. It's safe to paste this again." >&2
  exit 1
}
look() { try "$@" --query 'data[0].id' --raw-output; [ "$R" != None ] && [ "$R" != null ] || R=; }
make() { try "$@" --query data.id --raw-output; }
rules() { # name, description, statements. A newer heatpipe may need others than the ones there
  look iam policy list -c "$T" --name "$1"
  if [ -z "$R" ]; then make iam policy create -c "$T" --name "$1" --description "$2" --statements "$3"
  else try iam policy update --policy-id "$R" --statements "$3" --version-date "" --force; fi
}

echo "1/6 compartment"
look iam compartment list -c "$T" --name heatpipe --lifecycle-state ACTIVE; C=$R
[ -n "$C" ] || { make iam compartment create -c "$T" --name heatpipe --description "Machines that heatpipe creates and deletes" --wait-for-state ACTIVE; C=$R; }

echo "2/6 user"
look iam group list -c "$T" --name heatpipe; G=$R
[ -n "$G" ] || { make iam group create -c "$T" --name heatpipe --description "Works only in the compartment heatpipe"; G=$R; }
look iam user list -c "$T" --name heatpipe; U=$R
if [ -z "$U" ]; then
  try iam user get --user-id "${OCI_CS_USER_OCID:?}" --query data.email --raw-output; ME=$R
  make iam user create -c "$T" --name heatpipe --description "heatpipe on your laptop, with a key only" --email "${ME/@/+heatpipe@}"; U=$R
fi
try iam group list-users -c "$T" --group-id "$G" --all
case $R in *"$U"*) ;; *) try iam group add-user --group-id "$G" --user-id "$U" ;; esac

echo "3/6 key"
try iam user api-key list --user-id "$U"
case $R in *"$FP"*) ;; *) try iam user api-key upload --user-id "$U" --key "$KEY" ;; esac

echo "4/6 what this user may do"
rules heatpipe "heatpipe works in its own compartment" "[
 \"Allow group heatpipe to manage instance-family in compartment id $C\",
 \"Allow group heatpipe to manage volume-family in compartment id $C\",
 \"Allow group heatpipe to use virtual-network-family in compartment id $C\",
 \"Allow group heatpipe to read resource-availability in tenancy\",
 \"Allow group heatpipe to manage compute-capacity-reports in tenancy\"]"

echo "5/6 what a machine may do: stop itself"
look iam dynamic-group list -c "$T" --name heatpipe-machines
[ -n "$R" ] || make iam dynamic-group create -c "$T" --name heatpipe-machines --description "The machines in the compartment heatpipe" --matching-rule "ALL {instance.compartment.id = '$C'}"
rules heatpipe-machines "A machine in the compartment heatpipe may stop itself" "[
 \"Allow dynamic-group heatpipe-machines to use instances in compartment id $C where request.instance.id = target.instance.id\"]"

echo "6/6 network"
look network vcn list -c "$C" --display-name heatpipe --lifecycle-state AVAILABLE; V=$R
[ -n "$V" ] || { make network vcn create -c "$C" --display-name heatpipe --cidr-block 10.77.0.0/24 --wait-for-state AVAILABLE; V=$R; }
look network internet-gateway list -c "$C" --vcn-id "$V" --lifecycle-state AVAILABLE; I=$R
[ -n "$I" ] || { make network internet-gateway create -c "$C" --vcn-id "$V" --is-enabled true --display-name heatpipe --wait-for-state AVAILABLE; I=$R; }
try network vcn get --vcn-id "$V" --query 'data."default-route-table-id"' --raw-output
try network route-table update --rt-id "$R" --force --route-rules "[{\"destination\":\"0.0.0.0/0\",\"destinationType\":\"CIDR_BLOCK\",\"networkEntityId\":\"$I\"}]"
look network subnet list -c "$C" --vcn-id "$V" --display-name heatpipe --lifecycle-state AVAILABLE; S=$R
[ -n "$S" ] || { make network subnet create -c "$C" --vcn-id "$V" --display-name heatpipe --cidr-block 10.77.0.0/24 --wait-for-state AVAILABLE; S=$R; }
try iam availability-domain list -c "$T" --query "join(',', data[].name)" --raw-output; A=$R

echo
echo "Done. Copy these lines back to heatpipe:"
echo "tenancy=$T"
echo "user=$U"
echo "compartment=$C"
echo "subnet=$S"
echo "region=${OCI_REGION:?}"
echo "ads=$A"
