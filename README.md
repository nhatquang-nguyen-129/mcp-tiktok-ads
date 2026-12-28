<p align="left">
  <img src="kidsplaza.png" alt="KidsPlaza Logo" width="300"/>
</p>

This repository provides an internal **MCP server** on **Google Cloud Run** that lets **Claude** work with **TikTok Ads** through a custom connector. Claude only drafts plans, and **every change is approved by a human** before it reaches TikTok.

The architecture follows `mcp-facebook-ads`. The server is currently **read-only**: reports, campaigns, TikTok posts, and budget reports and suggestions from the budget sheet.

---

## Branches

| Branch | Purpose |
|------|--------|
| `main` | Stable production branch |
| `branch_1x` | Active development line for version **1.x** |

Documentation: [docs/](docs/README.md)

## Development

```
npm install
npm test        # no calls to TikTok or Google
npm run demo    # approval pages on http://localhost:8787 with fake data
```

---

## Ownership

Internal use only. Contact the internal Slack channel #data-engineering.
