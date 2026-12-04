# Authorise Stamp

For the person who manages your entity's DID. It takes about 5 minutes.

Stamp does not sign as your entity. It signs as a **Service DID** of your entity (`did:isbe:svc:…`): an identity of its own, controlled by your entity's DID, that can only register evidence and that you can deactivate at any time. Registering it is an operation of your entity, so **you** sign it, with your entity's key, on your own computer. That key never goes into Stamp.

## What you need

- [ ] **did-gen**, the ISBE identity tool ([installation](https://github.com/alastria/isbe-identity-did-gen#quick-start-register-in-isbe-command-line)), and your entity's keystore (for example, `identity.keystore.json`) with its passphrase. Its account must be a **controller** of your entity's DID.
- [ ] **A little balance in that account**, for the fee of the operation. If it has none, request it in the ISBE portal: **Faucet → Enter Wallet Address → Request**.

Whoever installs Stamp asks you for your entity's DID and your account's address. If you do not have the address at hand, `did-gen did --keystore ./identity.keystore.json --json` shows it as `eoa`.

## Sign the authorisation

1. Whoever installs Stamp sends you a file, `register-service-did-tx.json`: the operation that registers Stamp's key as a Service DID of your entity. Stamp has already simulated it against the network: it would go through.
2. In the folder where your keystore and that file are, run:

   ```bash
   did-gen sign-tx --keystore ./identity.keystore.json --tx-file register-service-did-tx.json
   ```

   did-gen asks for your passphrase, refuses to sign anything that is not from your account, and shows the signed operation: one line that starts with `0x`.
3. Send that line back to whoever installs Stamp. It is not secret, and it can only be used for this exact operation: Stamp checks that it is the one it prepared, signed by your account, before sending it to the network.

Signing does not send anything. Stamp's setup assistant sends it and shows when the network confirms it.

## Balance for Stamp

Stamp needs a little balance for network fees. If the ISBE portal's faucet cannot fund Stamp's address directly, its setup assistant can prepare a transfer from your account (`fund-stamp-tx.json`). Sign it exactly the same way:

```bash
did-gen sign-tx --keystore ./identity.keystore.json --tx-file fund-stamp-tx.json
```

## Permission to register evidence

No extra permission is needed: the active Service DID is what authorises Stamp in the evidence registry, and every evidence is attributed to your entity's DID. Your entity does not need `HASH_TIMESTAMP_ROLE`.

(An instance that cannot have a Service DID can instead choose **Authorised account (ROLE)** in step 3 of the setup assistant, or later in Settings › Identity and signing: an administrator of the evidence registry grants `HASH_TIMESTAMP_ROLE` to Stamp's own account, and its evidence is attributed to that account, not to any entity. A deployment can also fix the method with `REGISTRATION_MODE`; see the [advanced guide](advanced-installation.md).)

## Later

Extending the authorisation before it expires, publishing Stamp's verification address and deactivating Stamp are in the [advanced guide](advanced-installation.md#manage-stamps-service-did).
