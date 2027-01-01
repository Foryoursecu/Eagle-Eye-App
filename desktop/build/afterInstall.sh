#!/bin/bash
set -e

if [ -L '/usr/bin/eagleeye-desktop' ] || [ ! -e '/usr/bin/eagleeye-desktop' ]; then
  ln -sf '/opt/EagleEye/eagleeye-desktop' '/usr/bin/eagleeye-desktop' || true
fi

if [ -f '/opt/EagleEye/chrome-sandbox' ]; then
  chown root:root '/opt/EagleEye/chrome-sandbox' || true
  chmod 4755 '/opt/EagleEye/chrome-sandbox' || true
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
