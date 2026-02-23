# Fragment Stars plugin for Teleton Agent

External Teleton Agent plugin that creates TON payment deep-links and (after payment) triggers Telegram Stars purchase via a configured HTTP API.

## Plugin: build

From repo root:

```powershell
cd fragment-stars-plugin
npx tsc -p tsconfig.json
```

The plugin entrypoint is `fragment-stars-plugin/index.js`, which re-exports the compiled implementation from `fragment-stars-plugin/dist/`.

## Plugin: install into Teleton Agent

Teleton loads external plugins from:

- Linux: `~/.teleton/plugins/<plugin-name>/`
- Windows: `%USERPROFILE%\.teleton\plugins\<plugin-name>\`

Create the plugin directory and upload these files:

- `fragment-stars-plugin/index.js`
- `fragment-stars-plugin/dist/`
- `fragment-stars-plugin/package.json`
- `fragment-stars-plugin/package-lock.json`

`node_modules/` is usually not needed: Teleton runs `npm ci --ignore-scripts` automatically for directory plugins that have a lockfile.

Restart Teleton Agent (or enable hot reload) after deploying the updated files.

## Plugin config

Teleton merges `manifest.defaultConfig` with `config.yaml` plugin config.
The config key uses underscores (hyphens replaced with underscores):

```yaml
plugins:
  fragment_stars_plugin:
    fragment_api_url: "http://127.0.0.1:8000/api/v1/stars/purchase"
    payment_ttl_minutes: 15
    poll_interval_seconds: 10
    poll_attempts: 18
    payment_listen_address: "UQ..."
```

## API token (recommended: secrets)

The plugin sends header `x-fragment-api-token` when `fragment_api_token` is configured.
Set it as a Teleton plugin secret:

## Notes

- The plugin enforces `quantity >= 50` for creating a payment link.
- Don’t commit secrets (private keys, sessions, `.env`). See `.gitignore`.
