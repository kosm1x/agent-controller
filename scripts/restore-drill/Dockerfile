# Restore practice image: the store program, the drill and its self-test.
# The image needs no network and no mount at run time.
FROM debian:trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends sqlite3 \
 && rm -rf /var/lib/apt/lists/*

# Shows the store program's version in the build output.
RUN sqlite3 --version

COPY drill.sh selftest.sh /kit/
WORKDIR /drill
CMD ["bash", "/kit/drill.sh"]
