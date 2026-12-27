# Stellar Testnet Wallet Setup

Set up a Stellar Testnet account and fund it with Friendbot to test `StellarCred` without using real funds.

> Testnet XLM and test credentials have **no real monetary value**. Never paste secret keys (`S...`), recovery phrases, or production credentials into apps, issues, scripts, or environment files.

## Prerequisites

- A Chromium- or Firefox-based desktop browser (for the Freighter extension)
- A fresh Testnet-only account—do not reuse a mainnet wallet that holds real assets

## 1. Install and Initialize Freighter

1. Install the official Freighter browser extension from its store listing and pin it to your toolbar.
2. Create a new wallet or import a dedicated Testnet account.
3. Back up your recovery phrase offline according to Freighter's prompts; never share it or commit it to Git.

## 2. Switch to Testnet

1. Open Freighter and go to network settings.
2. Select **Testnet** (`Test SDF Network ; September 2015`).
3. Confirm the active network badge reads **Testnet** before connecting to `StellarCred` or signing any challenge.

## 3. Fund the Account via Friendbot

Copy your public `G...` address from Freighter and request Testnet XLM from Friendbot:

```bash
curl -fsS "[https://friendbot.stellar.org/?addr=GYOUR_PUBLIC_ADDRESS](https://friendbot.stellar.org/?addr=GYOUR_PUBLIC_ADDRESS)"