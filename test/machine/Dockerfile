# plain: a cloud's fresh Ubuntu, as far as heatpipe can tell, with what setup.sh downloads already in its cache.
# ready: the same after machine/setup.sh. What changes often comes last, so that a rebuild downloads nothing.
FROM ubuntu:24.04 AS plain
RUN apt-get update -q && apt-get install -yq --no-install-recommends \
  systemd systemd-sysv dbus iproute2 ca-certificates curl git nftables openssh-server squashfs-tools unzip util-linux xz-utils
RUN mkdir -p /var/cache/heatpipe && cd /var/cache/heatpipe && \
  curl -fsSLO https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip && \
  curl -fsSLO https://github.com/jdx/mise/releases/download/v2026.12.15/mise-v2026.12.15-linux-x64.tar.xz && \
  mkdir -p /etc/heatpipe-test && unzip -qj bun-linux-x64.zip '*/bun' -d /etc/heatpipe-test
RUN apt-get update -q && apt-get install -yq --no-install-recommends libatomic1 locales tzdata zsh
RUN systemctl enable ssh && systemctl mask systemd-resolved systemd-networkd getty.target console-getty.service && rm -f /etc/ssh/ssh_host_*
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
COPY test/machine/cloud.ts test/machine/heatpipe-test-cloud.service /etc/heatpipe-test/
RUN ln -s /etc/heatpipe-test/heatpipe-test-cloud.service /etc/systemd/system/ && systemctl enable heatpipe-test-cloud

FROM plain AS ready
COPY machine /machine
RUN sh /machine/setup.sh
