# DevOps: open-the-door

- **M1:** the checks run in parts with one gate (ADR-011); the deploy workflow asks for that gate.
- **M2 part 6, one image for both sites** (ADR-012). The `web` image also holds the browser app when the
  build gets `SPORTSPARK_WEB_CLIENT_ID`; without it the stage does nothing. A build with it takes about a
  minute longer.
- **Opening and closing** is a changed settings file and one run of `release.sh`, without a build
  (`docs/deploy/production.md` section 3e). `deploy/rehearse.sh` does both, and first tries an image built for
  another client id, which must be refused.
- **M2 part 7** (ADR-013): the build writes a `.br` file beside each script and the proxy sends it
  (`precompressed br`). A release whose scripts are sent in another form fails its check. The proxy is now
  Caddy 2.11, because 2.10 sends such a file as a part (206); the check found it in CI.
- **`deploy/rehearse.sh` does not build the images.** A run on images from before the change passed and
  proved nothing about part 7. It now says at the start when each image was built.
- **Going back** works as before. A release from before the browser app is put back with a warning, and its
  links are checked as that release serves them.
- **Open:** the owner's items: a second DNS
  name, a second client at the sign-in service (DEC-018), and whether it opens (DEC-133).
- **M2 part 8:** the job for the browser app installs Firefox too and runs the path in all three engines. The
  patch of the browser library is in `patches/`, which the image build already copies.
- **M2 part 9:** `release.sh` also refuses an image whose own sign-in page sends the browser app's people to
  another address than `CUSTOMER_WEB_ORIGIN`; `deploy/rehearse.sh` tries one. Two repository variables hold that
  address now: `WATCH_APP_URL` and `VITE_AUTH_APP_CLIENT_IDS`. The order for opening is step 11a of
  `docs/runbooks/launch.md`.
