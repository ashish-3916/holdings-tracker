<img width="1549" height="1297" alt="image" src="https://github.com/user-attachments/assets/7daf9f7e-a9c4-4fc1-be64-59c52fb3e295" />




# Holdings Tracker

A small local dashboard that combines your holdings from multiple brokers/apps (INDmoney, Vested, Kite, Shareworks, E*TRADE, ...) into one view, using live prices from Yahoo Finance.

## Run it

Requires **Node.js 18+**. There are no dependencies to install.

```bash
git clone https://github.com/ashish-3916/holdings-tracker.git
cd holdings-tracker
node server.js
```

Then open http://localhost:3000.

Options (environment variables):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOLDINGS_FILE` | `data/holdings.json` | Where your holdings are stored. Point it at another file to keep a separate (e.g. demo) portfolio. |

```bash
PORT=3001 HOLDINGS_FILE=data/demo.json node server.js
```

## Using it

- **Add a holding:** ticker (or company name, with autocomplete), shares, buy price, the currency you paid in (USD/INR), and the broker. Pick *Custom...* in the broker list for any broker not listed. tip : download csv from brokers and ask claude to add it .
- **Indian stocks:** use the NSE/BSE ticker with a suffix, e.g. `RELIANCE.NS` or `TCS.BO`. Choosing one from autocomplete sets the currency to INR for you.
- **Grouped view:** each stock is one row combining all your lots (total shares, weighted average cost, invested, value, day change, P&L). Click a row to expand the individual lots, where you can edit or delete each one.
- **Filters:** multiselect Brokers and Stocks. They apply to the summary cards, donuts and table. Your selection is remembered.
- **Donuts:** allocation by stock, sector and broker.
- **Performance columns:** after Total P&L, colour-coded price change per stock over 1D, 1W, 1M, 6M and 1Y (green up, red down). Shows "n/a" where a stock hasn't existed that long. Click a header to sort by it.
- **Display currency:** pick USD/INR/EUR/GBP at the top right. Amounts are converted at Yahoo's live FX rate.

## Your data

Holdings are saved to `data/holdings.json` on your machine. That folder is in `.gitignore`, so your portfolio is never committed. Back the file up if you care about it, and copy it to move machines.

The server only listens on `127.0.0.1`, so it isn't reachable from other devices on your network.

## Caveats

- Prices come from Yahoo Finance's unofficial endpoints and can be delayed or occasionally rate-limited. If a price is temporarily unavailable, the last known price is used.
- Value, Invested and P&L amounts are converted at **today's** FX rate for both cost and value, so they don't include currency gains/losses since you bought. P&L % is calculated in each stock's own currency.
- Mutual funds: US funds should work via their Yahoo ticker. Indian mutual funds aren't reliably available on Yahoo and aren't supported yet.

## Project layout

```
server.js          HTTP server, Yahoo proxy (quotes, sector, search), storage
public/index.html  The whole dashboard (HTML, CSS, JS)
data/              Your holdings (gitignored)
```

API: `GET /api/portfolio?base=USD`, `GET /api/search?q=...`, `GET /api/performance`, `POST /api/holdings`, `PUT/DELETE /api/holdings/:id`.
