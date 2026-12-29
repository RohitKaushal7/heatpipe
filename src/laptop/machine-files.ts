import firewall from "../../machine/firewall.nft" with { type: "text" };
import firewallService from "../../machine/heatpipe-firewall.service" with { type: "text" };
import offService from "../../machine/heatpipe-off.service" with { type: "text" };
import offTimer from "../../machine/heatpipe-off.timer" with { type: "text" };
import runnerService from "../../machine/heatpipe-runner.service" with { type: "text" };
import off from "../../machine/off.sh" with { type: "text" };
import oracleStop from "../../machine/oracle-stop.sh" with { type: "text" };
import setup from "../../machine/setup.sh" with { type: "text" };

/** Where a machine keeps heatpipe's own files. */
export const LIB = "/usr/local/lib/heatpipe";
/** Everything in machine/, which goes into LIB. setup.sh there does the rest. */
export const machineFiles: Record<string, string> = {
  "off.sh": off,
  "oracle-stop.sh": oracleStop,
  "setup.sh": setup,
  "firewall.nft": firewall,
  "heatpipe-firewall.service": firewallService,
  "heatpipe-off.service": offService,
  "heatpipe-off.timer": offTimer,
  "heatpipe-runner.service": runnerService,
};
