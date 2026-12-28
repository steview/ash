# Screenshots on pull requests

If a project has a user interface, give it an executable `.ash/screenshots` script, and Ash's pull requests show what each change does to it. The script starts the app however your stack does, and writes PNG, JPEG, GIF or WebP files to the folder in `ASH_SCREENSHOTS`. Ash runs it on the branch and on the base, once the change has been reviewed. The pull request shows each image that differs, before and after, and each new one, and lists the rest as unchanged. A web app's script might be:

```sh
#!/bin/sh
set -eu
npm ci
npm start &
curl --silent --output /dev/null --retry 60 --retry-delay 1 --retry-connrefused http://localhost:3000
for page in home basket; do
  chromium --headless --no-sandbox --window-size=1280,800 \
    --screenshot="$ASH_SCREENSHOTS/$page.png" "http://localhost:3000/$page"
done
```

- **Put what it needs in `.ash/Containerfile`**, such as a browser or an emulator. It runs in the same sandbox as the check, with the same services and network.
- **Make it steady.** Ash compares files exactly, so a clock, an animation or random data makes an image look changed every time.
- **The builder keeps it up to date.** Ash tells it to add a picture of each screen it changes, and to look at the result.
- **Skip work when you can.** `ASH_BASE` is the base commit, so the script can exit without taking any when `git diff` shows nothing that matters to it.
- **It never fails a run.** If the script fails or takes over `timeouts.screenshot_minutes` (default 10), the gate table says so. Ash shows up to 20 images of up to 5 MB each.

Use made-up data: anyone who can see the pull request can see the images, and the secret scan can't read them. Ash keeps them in the project's repository under `refs/ash/screenshots/<ticket>`, which isn't a branch, so clones and CI ignore it. They stay after the pull request closes. To delete a ticket's, run `git push origin --delete refs/ash/screenshots/12`. Cloud sessions can't take screenshots yet.
