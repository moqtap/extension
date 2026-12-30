
## Chrome Installation

1. Download **moqtap-chrome-@@TAG@@.zip** from the assets below
2. Unzip the file to a folder on your computer
3. Open Chrome and navigate to `chrome://extensions`
4. Enable **Developer mode** (toggle in the top-right corner)
5. Click **Load unpacked** and select the unzipped folder
6. Open DevTools (F12) — you'll see a new **WebTransport** panel

> **Note:** Chrome does not support installing extensions from `.zip` files directly.
> You must unzip first, then load the unpacked folder.

## Firefox Installation

1. Download **moqtap-firefox-@@TAG@@.zip** from the assets below
2. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`
3. Click **Load Temporary Add-on**
4. Select the downloaded `.zip` file (no need to unzip)
5. Open DevTools (F12) — you'll see a new **WebTransport** panel

> **Note:** Temporary add-ons are removed when Firefox closes.
> For permanent installation, the extension must be signed via [Mozilla Add-ons](https://addons.mozilla.org).
