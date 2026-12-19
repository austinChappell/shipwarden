# The SSH test hosts of `npm run test:remote` (docs/ssh-hosts-design.md, section 11).
#
# Two targets:
# - plain: sshd is PID 1. There is no systemd, so the runtime uses setsid.
# - systemd: systemd is PID 1, and linger is on for the test user. The runtime uses systemd-run --user.
#
# The test user is "tester". It has no password. The tests copy a new public key into the container at each run.
FROM ubuntu:22.04 AS base

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-server git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Only key logins. sshd refuses root.
RUN useradd --create-home --shell /bin/bash tester \
    && passwd --lock tester \
    && mkdir -p /run/sshd \
    && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/test.conf

# A fake agent in ~/.local/bin. The preflight check must find it, also when the shell of SSH does not add the folder.
RUN install -d -o tester -g tester /home/tester/.local /home/tester/.local/bin \
    && printf '#!/bin/sh\necho fake claude\n' > /home/tester/.local/bin/claude \
    && chmod 755 /home/tester/.local/bin/claude \
    && chown tester:tester /home/tester/.local/bin/claude

FROM base AS plain

# The host keys are new for each image. sshd writes its log to stderr (docker logs).
RUN ssh-keygen -A
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]

FROM base AS systemd

RUN apt-get update \
    && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd \
    && rm -rf /var/lib/apt/lists/*

# Linger is on for the test user. loginctl enable-linger needs a running systemd, so the image writes its file.
# The units that need hardware stop in a container, so the image masks them.
RUN ssh-keygen -A \
    && mkdir -p /var/lib/systemd/linger \
    && touch /var/lib/systemd/linger/tester \
    && systemctl enable ssh \
    && systemctl mask getty@tty1.service console-getty.service systemd-udevd.service systemd-udev-trigger.service \
        systemd-modules-load.service sys-kernel-config.mount sys-kernel-debug.mount systemd-remount-fs.service

EXPOSE 22
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
