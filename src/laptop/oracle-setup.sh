# heatpipe's setup for Oracle Cloud. It creates four things in your account, all named heatpipe:
#
#   a compartment   a folder for heatpipe's machines and disks, apart from everything else you have
#   a user          for heatpipe on your laptop. It has no password, works only in that folder, and can see your account's limits
#   a rule          that lets a machine in that folder stop itself, so that it doesn't cost money while you're away
#   a network       so that those machines can reach the internet
#
# It starts no machine and costs nothing. It leaves everything that you already have alone, and you can paste it again.
# To lock heatpipe out later, delete the user heatpipe.
set -eu
T=${OCI_TENANCY:?paste this into Oracle Cloud Shell}
KEY='@KEY@'
FP=@FINGERPRINT@
SAID=$(mktemp)
stop() { echo "$1" >&2; echo "Stopped. It's safe to paste this again." >&2; exit 1; }
# Who may do what is decided in the account's home region, whichever one the console shows.
ask() {
  case "$1 $2" in
    "iam availability-domain" | "iam region-subscription") oci "$@" </dev/null ;;
    "iam "*) oci "$@" --region "$HOME_REGION" </dev/null ;;
    *) oci "$@" </dev/null ;;
  esac
}
# Oracle takes a moment to know what was just made. Anything else that fails stops all of it.
passes() { grep -Eq 'NotAuth|IncorrectState|TooMany|"status": 5|timed out' "$SAID"; }
rest() { echo "   Oracle isn't ready yet, trying again" >&2; sleep "${WAIT:-10}"; }
try() {
  for i in 1 2 3 4 5 6 7 8; do
    R=$(ask "$@" 2>"$SAID") && return 0
    passes || break
    rest
  done
  stop "$(cat "$SAID")"
}
THERE="data[?\"lifecycle-state\"!='DELETED' && \"lifecycle-state\"!='DELETING' && \"lifecycle-state\"!='TERMINATED' && \"lifecycle-state\"!='TERMINATING'] | [0]"
# have WHAT DESCRIPTION list... -- create...
# Finds what an earlier paste made, or makes it. It is looked for again before each try, because one that failed may have been done all
# the same. Something of the same name that heatpipe didn't make is left alone.
have() {
  local what=$1 about=$2 look=() id; shift 2
  while [ "$1" != -- ]; do look+=("$1"); shift; done; shift
  for n in 1 2 3 4 5 6 7 8; do
    try "${look[@]}" --query "$THERE.id" --raw-output; id=$R
    if [ -n "$id" ] && [ "$id" != None ]; then
      [ -z "$about" ] || try "${look[@]}" --query "$THERE.description" --raw-output
      [ -z "$about" ] || [ "$R" = "$about" ] ||
        stop "There is already a $what that heatpipe didn't create, so it was left alone. Rename or delete it first."
      R=$id NEW=; return 0
    fi
    R=$(ask "$@" --query data.id --raw-output 2>"$SAID") && { NEW=yes; return 0; }
    passes || grep -q 'Conflict\|AlreadyExists' "$SAID" || break
    rest
  done
  stop "$(cat "$SAID")"
}
rules() { # name, description, statements. A newer heatpipe may need others than the ones there
  have "policy named $1" "$2" iam policy list -c "$T" --name "$1" -- iam policy create -c "$T" --name "$1" --description "$2" --statements "$3"
  [ -n "$NEW" ] || try iam policy update --policy-id "$R" --statements "$3" --version-date "" --force
}
try iam region-subscription list --query 'data[?"is-home-region"] | [0]."region-name"' --raw-output; HOME_REGION=$R

echo "1/6 a compartment: the folder for heatpipe's machines and disks"
A="Machines that heatpipe makes and deletes"
have "compartment named heatpipe" "$A" iam compartment list -c "$T" --name heatpipe -- iam compartment create -c "$T" --name heatpipe --description "$A"; C=$R

echo "2/6 a user, who can only work in that folder"
A="Works only in the compartment heatpipe"
have "group named heatpipe" "$A" iam group list -c "$T" --name heatpipe -- iam group create -c "$T" --name heatpipe --description "$A"; G=$R
ME=$(ask iam user get --user-id "${OCI_CS_USER_OCID:-none}" --query data.email --raw-output 2>/dev/null || true)
A="heatpipe on a laptop, by key only"
have "user named heatpipe" "$A" iam user list -c "$T" --name heatpipe -- iam user create -c "$T" --name heatpipe --description "$A" ${ME:+--email "${ME/@/+heatpipe@}"}; U=$R
try iam group list-users -c "$T" --group-id "$G" --all
case $R in *"$U"*) ;; *) try iam group add-user --group-id "$G" --user-id "$U" ;; esac

echo "3/6 its key, which your laptop has the other half of"
try iam user api-key list --user-id "$U"
case $R in
  *"$FP"*) ;;
  *)
    try iam user api-key list --user-id "$U" --query "length(data)" --raw-output
    [ "${R:-0}" -lt 3 ] || stop "The user heatpipe already has three keys, which is the most that Oracle allows. Delete one that you no longer use: in Oracle's console, search for Users, open heatpipe, API keys."
    try iam user api-key upload --user-id "$U" --key "$KEY"
    ;;
esac

echo "4/6 what this user may do"
rules heatpipe "heatpipe works in its own compartment" "[
 \"Allow group heatpipe to manage instance-family in compartment id $C\",
 \"Allow group heatpipe to manage volume-family in compartment id $C\",
 \"Allow group heatpipe to use virtual-network-family in compartment id $C\",
 \"Allow group heatpipe to read resource-availability in tenancy\",
 \"Allow group heatpipe to manage compute-capacity-reports in tenancy\"]"

echo "5/6 a rule: a machine may stop itself"
A="The machines in the compartment heatpipe"
B="ALL {instance.compartment.id = '$C'}"
have "dynamic-group named heatpipe-machines" "$A" iam dynamic-group list -c "$T" --name heatpipe-machines -- iam dynamic-group create -c "$T" --name heatpipe-machines --description "$A" --matching-rule "$B"
[ -n "$NEW" ] || try iam dynamic-group update --dynamic-group-id "$R" --matching-rule "$B" --force
rules heatpipe-stop "A machine in the compartment heatpipe may stop itself" "[
 \"Allow dynamic-group heatpipe-machines to use instances in compartment id $C where all {request.instance.id = target.instance.id, request.permission = 'INSTANCE_POWER_ACTIONS'}\"]"

echo "6/6 a network, to reach the internet"
have network "" network vcn list -c "$C" --display-name heatpipe -- network vcn create -c "$C" --display-name heatpipe --cidr-block 10.77.0.0/24; V=$R
have gateway "" network internet-gateway list -c "$C" --vcn-id "$V" --display-name heatpipe -- network internet-gateway create -c "$C" --vcn-id "$V" --is-enabled true --display-name heatpipe; I=$R
try network vcn get --vcn-id "$V" --query 'data."default-route-table-id"' --raw-output
try network route-table update --rt-id "$R" --force --route-rules "[{\"destination\":\"0.0.0.0/0\",\"destinationType\":\"CIDR_BLOCK\",\"networkEntityId\":\"$I\"}]"
have subnet "" network subnet list -c "$C" --vcn-id "$V" --display-name heatpipe -- network subnet create -c "$C" --vcn-id "$V" --display-name heatpipe --cidr-block 10.77.0.0/24; S=$R
try iam availability-domain list -c "$T" --query "join(',', data[].name)" --raw-output; A=$R

echo
echo "Done. Copy these six lines, and paste them where heatpipe is waiting:"
echo "tenancy=$T"
echo "user=$U"
echo "compartment=$C"
echo "subnet=$S"
echo "region=${OCI_REGION:?}"
echo "ads=$A"
