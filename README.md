# Watch Remote

Control the RemNote flashcard queue from an Apple Watch: reveal the answer, rate the card (Again, Hard, Good, Easy), undo, and answer multiple-choice cards with lettered buttons.

## What you need

- The Watch Remote app on your Apple Watch.
- A relay: a small server you deploy to your own free Cloudflare account. The code is in this repository (`relay/`).

## Setup

1. In this plugin's settings, set **Watch relay address** to your relay's address.
2. Open the app on your watch. It shows a 6-digit code.
3. Type the code into **Watch pairing code**. Pairing is saved with your RemNote account, so your other devices are paired too.

## Data and privacy

This plugin sends data to the relay address **you** enter, which is a third-party service (Cloudflare) running under your own account:

- **Sent:** whether the queue is open, whether the answer is showing, a random code for the current card, the number of multiple-choice options, and your device type (Mac or iPad).
- **Not sent:** the text of your cards, your notes, or anything else in your knowledge base.
- Only a watch you have paired can control your queue. Pairing codes expire after 5 minutes and access tokens are stored hashed.

The plugin uses RemNote's own queue functions (show answer, rate card, go back), so scheduling works exactly as when you click the buttons yourself.

## Repository

The RemNote plugin is at the top level (`src/`, `public/`). The relay is in `relay/` and the watch app in `watch/`. See `DEVELOPING.md`.
