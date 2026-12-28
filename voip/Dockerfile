# Listening by phone: Asterisk with the settings from the administration.
FROM ubuntu:26.04
RUN apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends asterisk ffmpeg nodejs ca-certificates && rm -rf /var/lib/apt/lists/* /etc/asterisk/*
COPY phone.mjs /opt/orca/phone.mjs
CMD ["node", "/opt/orca/phone.mjs"]
