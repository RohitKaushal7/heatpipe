FROM ubuntu:24.04
COPY machine/setup.sh /setup.sh
RUN sh /setup.sh && mkdir -p /run/sshd
CMD ["/usr/sbin/sshd", "-D", "-e"]
