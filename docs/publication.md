# Publishing the repository and the first release

For the organisation's administrators and the maintainers, not for entities installing Stamp. These steps are manual: nothing in CI renames the repository, changes its visibility, pushes an image or creates a tag. Do them in this order; each block names who does it.

## 0. Before anything (blocking)

- [x] **`NOTICE`**: copyright holder Alastria. It is in the archive and in the image.
- [ ] **PRO verification portal online.** `https://verifier.portal.redisbe.com` must resolve and serve before the release is announced for PRO: every document stamped on PRO carries a QR code that points to it (`src/infrastructure/config/isbe-networks.ts`). PRE's portal is `https://verifier.pre.portal.redisbe.com`.
  ```bash
  curl -sSI https://verifier.portal.redisbe.com
  ```
- [ ] **This preparation merged into `main`**, with the *Release* workflow green on its pull request (it builds the image for both platforms and scans the archive and the image, without publishing).

## 1. A repository with a clean history (organisation admin + maintainer)

The repository goes public with one initial commit: a force-push to `main` is not enough, because the pull requests keep the old commits reachable.

1. **Admin:** rename `red-isbe/isbe-stamp` to `red-isbe/isbe-stamp-legacy`. It stays private, with its issues and pull requests, as the archive of the development history.
2. **Admin:** create a new, empty, **private** repository `red-isbe/isbe-stamp`: no README, licence or `.gitignore`.
3. **Maintainer:** push the tree of `main` as a single commit:
   ```bash
   git fetch origin && git switch --detach origin/main
   ```
   ```bash
   git checkout --orphan publication && git commit -m "ISBE Stamp 0.1.0"
   ```
   ```bash
   git push https://github.com/red-isbe/isbe-stamp.git publication:main
   ```
   `origin` keeps its URL, which is now the new repository. Bring the local `main` to it:
   ```bash
   git fetch origin && git switch -C main origin/main
   ```
4. **Admin:** settings of the new repository (they are not copied from the old one):
   - *General:* description, website `https://redisbe.com`, topics; Issues on, Wiki off.
   - *Actions › General:* allow only GitHub-owned actions and `docker/*`; require actions to be pinned to a full-length commit SHA; *Workflow permissions:* **Read repository contents** (the workflows ask for more job by job); do not allow Actions to create or approve pull requests.
   - *Code security:* Dependabot alerts and security updates, secret scanning and push protection.
   - *Rules › Rulesets:*
     - `main`: require a pull request, require the *Typecheck and tests* and *Gitleaks* checks, block force pushes and deletion.
     - Tags `v*`: only administrators (or a bypass list with the release maintainers) may create them; nobody may update or delete them.
5. **Admin, organisation settings:** *Packages* must allow **public** container packages, or the image cannot be made public in step 4.

## 2. Make it public (organisation admin)

1. *Settings › Danger zone › Change visibility › Public.*
2. *Code security:* turn on **Private vulnerability reporting** (`SECURITY.md` sends reports there; it is only available on public repositories).
3. Check, signed out or in a private window, that the README, `docs/installation.md` and the issue forms show.

## 3. The release (maintainer)

The version is in `package.json`; the tag must match it.

```bash
git switch main && git pull --ff-only
```

```bash
git tag v0.1.0 && git push origin v0.1.0
```

The *Release* workflow:

1. checks the tag against `package.json`, runs the typecheck and the tests;
2. builds `isbe-stamp-0.1.0.zip` and scans the committed tree, the zip and the image for secrets, private or developer files and traces of development networks (`scripts/check-release-artifacts.sh`), and both platforms' images for HIGH or CRITICAL vulnerabilities with a fix available (`scripts/scan-vulnerabilities.sh`);
3. builds `ghcr.io/red-isbe/isbe-stamp:0.1.0` for `linux/amd64` and `linux/arm64`, with OCI labels and annotations (version, commit, licence, source), an SBOM and provenance; checks before pushing that the provenance names the repository and the commit and has no personal data (`scripts/check-provenance.sh`), then pushes it;
4. publishes the release with the zip, the image digest, the pull commands and the zip's SHA-256 in its notes.

If a step fails, nothing after it runs. A vulnerability found after a quiet period usually means a newer base image or Alpine fix exists: merge Dependabot's base image update, or simply re-run the workflow (`apk upgrade` takes the current fixes). Otherwise: fix it in a pull request, delete the tag (`git push origin :refs/tags/v0.1.0`, an administrator because of the tag ruleset) and tag the fixed commit.

## 4. The image (organisation admin)

The first push creates the package `red-isbe/isbe-stamp` in GHCR.

1. *Organisation › Packages › isbe-stamp › Package settings:* check it is linked to the repository and change its visibility to **Public**.
2. Check, signed out of GHCR, that it can be pulled and that both platforms, the SBOM and the provenance are there:
   ```bash
   docker logout ghcr.io
   ```
   ```bash
   docker pull ghcr.io/red-isbe/isbe-stamp:0.1.0
   ```
   ```bash
   docker buildx imagetools inspect ghcr.io/red-isbe/isbe-stamp:0.1.0
   ```
   The digest shown must be the one in the release notes.

## 5. Checks with what an entity gets (maintainer)

On a machine with Docker and no GitHub credentials:

- [ ] **Clean installation** from the release zip, following `docs/installation.md` word for word, up to a registered document on PRE.
- [ ] **Clean installation with the published image** (`docs/advanced-installation.md`, *Using the published image*).
- [ ] **Update with persistence:** with a test record in the data volume, follow *Updates* (rebuild from the zip, then switch to the published image) and check the record, the documents, the setup and the key are still there.
- [ ] The stamped PDF's QR opens the verification portal of its network and shows the document.

## 6. Close

- [ ] Comment on the release task in Jira with the links to the release, the image and its digest, and the documentation; close it.
