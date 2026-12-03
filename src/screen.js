import { getWallets } from "@wallet-standard/app";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import * as chain from "./chain.js";

const el = (id) => document.getElementById(id);
const seconds = () => Math.floor(Date.now() / 1000);
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 8,
});
const time = (unix) =>
  new Date(unix * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
const zonedTime = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});
const qty = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
const { network, mainnet, collateralName, openingLiquidity } = chain;
const cluster = "solana:" + network;
const amountPresets = [...document.querySelectorAll("[data-amount]")];
const navigationLinks = [...document.querySelectorAll("[data-nav]")];
const viewPanels = [...document.querySelectorAll("[data-view-panel]")];
const railCompact = window.matchMedia("(max-width: 850px)");

let walletSession;
let signer;
let state;
let holdings = [0, 0];
let side;
let addingToRound = false;
let lastPrediction;
let skippedRound;
let busy = false;
let refreshing = false;
let lookingUpMarket = true;
let marketLookupFailed = false;
let rounds;
let directoryFailed = false;
let directoryRequest;
let portfolio;
let walletFunds;
let portfolioRequest = 0;
let positionLimit = 6;
let roundLimit = 6;
let toastTimeout;
let chartKey;
const registry = getWallets();
let walletChoices = [];

function refreshWalletChoices() {
  walletChoices = registry
    .get()
    .filter(
      (wallet) =>
        wallet.features["standard:connect"] &&
        wallet.features["solana:signTransaction"],
    );
  const select = el("wallet-choice");
  const previous = select.selectedOptions[0]?.textContent;
  select.replaceChildren(
    ...walletChoices.map((wallet, index) => new Option(wallet.name, index)),
  );
  const selected = walletChoices.findIndex(
    (wallet) => wallet.name === previous,
  );
  if (selected >= 0) select.selectedIndex = selected;
  select.hidden = walletChoices.length < 2 || Boolean(signer);
}

function addressFrom(text, label) {
  try {
    return new PublicKey(text.trim());
  } catch {
    throw new Error("Enter a valid Solana " + label + " address.");
  }
}

function status(message, error = false) {
  el("status").textContent = message;
  el("status").classList.toggle("error", error);
}

function toast(message, error = false) {
  const notice = el("toast");
  clearTimeout(toastTimeout);
  notice.classList.toggle("error", error);
  notice.hidden = false;
  notice.textContent = message;
  toastTimeout = setTimeout(
    () => {
      notice.hidden = true;
    },
    error ? 8000 : 4200,
  );
}

function onSent(message, signature) {
  status(message + (signature ? "…" : ""));
  if (!signature) return;
  const entry = document.createElement("li");
  const link = document.createElement("a");
  link.href = chain.explorer("tx", signature);
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = "Explorer ↗";
  entry.append(message + " · ", link);
  el("activity").prepend(entry);
}

function phase(round) {
  if (round.outcome) return "settled";
  return round.expiry > seconds() ? "open" : "pending";
}

function nextOpenRound(list = rounds ?? [], skip = skippedRound) {
  return list.find(
    (round) => phase(round) === "open" && !(skip && round.address.equals(skip)),
  );
}

function roundLink(round, supportingText, statusText) {
  const row = document.createElement("li");
  const link = document.createElement("a");
  const url = new URL(location.href);
  const address = round.address.toBase58();
  url.searchParams.set("market", address);
  url.hash = "question";
  link.href = url;
  if (state?.address.equals(round.address))
    link.setAttribute("aria-current", "true");
  link.onclick = (event) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    action("Loading market from Solana…", async () => {
      await load(round.address, url);
      el("question").focus({ preventScroll: true });
      el("question").scrollIntoView({ block: "start" });
      return "Market and locked settlement rule loaded from Solana.";
    });
  };
  const details = document.createElement("span");
  details.className = "round-title";
  const title = document.createElement("strong");
  title.textContent =
    "SOL/USD · " +
    new Date(round.expiry * 1000).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  const subtitle = document.createElement("small");
  subtitle.textContent = supportingText;
  details.append(title, subtitle);
  const badge = document.createElement("span");
  badge.className = "tag round-" + phase(round);
  badge.textContent = statusText;
  const mark = document.createElement("span");
  mark.className = "round-mark";
  mark.setAttribute("aria-hidden", "true");
  mark.textContent = "≋";
  link.append(mark, details, badge);
  row.append(link);
  return row;
}

function renderRounds() {
  const filter = el("round-filter").value;
  const visible = (rounds ?? []).filter(
    (round) => filter === "all" || phase(round) === filter,
  );
  el("round-list").replaceChildren(
    ...visible.slice(0, roundLimit).map((round) => {
      const opening = "Opened at " + usd.format(round.opening);
      const label = round.outcome
        ? "Settled · " + (round.outcome === 1 ? "YES" : "NO")
        : phase(round) === "open"
          ? "Trading open"
          : "Awaiting proof";
      return roundLink(
        round,
        round.outcome
          ? opening + " · Closed at " + usd.format(round.closing)
          : opening,
        label,
      );
    }),
  );
  el("round-list-status").textContent = directoryFailed
    ? "The market directory is unavailable. You can still load a known address."
    : !rounds
      ? "Checking " + network + "…"
      : visible.length
        ? ""
        : rounds.length
          ? "No rounds match this filter."
          : "No rounds have been opened on " + network + ".";
  el("round-list-status").hidden = !el("round-list-status").textContent;
  el("more-rounds").hidden = visible.length <= roundLimit;
}

function renderPortfolio() {
  el("fund-wallet").hidden = mainnet || !signer;
  el("fund-wallet").disabled = busy;
  el("wallet-balance").hidden = !walletFunds;
  if (walletFunds)
    el("wallet-balance").textContent =
      qty.format(walletFunds.sol) +
      (mainnet ? " SOL · " : " devnet SOL · ") +
      qty.format(walletFunds.usdc) +
      " " +
      collateralName;
  const held = (rounds ?? []).flatMap((round) => {
    const balance = portfolio?.get(round.address.toBase58());
    return balance?.some((amount) => amount > 0) ? [{ round, balance }] : [];
  });
  el("portfolio-status").textContent = !signer
    ? "Connect a wallet to see your positions."
    : !portfolio
      ? "Checking wallet positions…"
      : !held.length
        ? "Your wallet has no open or unclaimed positions."
        : "";
  el("portfolio-status").hidden = !el("portfolio-status").textContent;
  el("portfolio-list").replaceChildren(
    ...held.slice(0, positionLimit).map(({ round, balance }) => {
      const claimable = round.outcome ? balance[round.outcome - 1] : 0;
      const holdings =
        qty.format(balance[0]) + " YES · " + qty.format(balance[1]) + " NO";
      return roundLink(
        round,
        holdings,
        claimable > 0
          ? qty.format(claimable) + " " + collateralName + " claimable"
          : round.outcome
            ? "Settled"
            : phase(round) === "open"
              ? "Open"
              : "Awaiting proof",
      );
    }),
  );
  el("more-positions").hidden = held.length <= positionLimit;
}

async function refreshPortfolio() {
  const request = ++portfolioRequest;
  const wallet = signer;
  if (!wallet) {
    walletFunds = undefined;
    portfolio = undefined;
    renderPortfolio();
    return;
  }
  try {
    const [funds, positions] = await Promise.all([
      chain.walletBalance(wallet.publicKey),
      chain.portfolioPositions(
        (rounds ?? []).map((round) => round.address),
        wallet.publicKey,
      ),
    ]);
    if (wallet !== signer || request !== portfolioRequest) return;
    walletFunds = funds;
    portfolio = positions;
    renderPortfolio();
  } catch {
    if (wallet === signer && request === portfolioRequest) {
      el("portfolio-status").textContent =
        "Wallet balances are temporarily unavailable.";
      el("portfolio-status").hidden = false;
    }
  }
}

function refreshDirectory() {
  if (!directoryRequest) {
    directoryRequest = chain
      .readMarketDirectory()
      .then((list) => {
        rounds = list;
        directoryFailed = false;
        renderRounds();
        void refreshPortfolio();
        return list;
      })
      .catch((error) => {
        directoryFailed = true;
        renderRounds();
        throw error;
      })
      .finally(() => {
        directoryRequest = undefined;
      });
  }
  return directoryRequest;
}

function currentQuote() {
  if (!state || !side) return;
  let amount;
  try {
    amount = chain.toMicro(el("amount").value);
  } catch {
    return;
  }
  const output = chain.estimateTrade(state, side, amount, seconds());
  if (output <= 0) return;
  const slippage = Number(el("slippage").value);
  const minimum = Number(
    (BigInt(output) * BigInt(10_000 - slippage)) / 10_000n,
  );
  return { amount, output, minimum: Math.max(1, minimum) };
}

function amountError() {
  let amount;
  try {
    amount = chain.toMicro(el("amount").value);
  } catch {
    return "Enter a positive amount with up to six decimal places.";
  }
  return walletFunds && amount > Math.round(walletFunds.usdc * 1e6)
    ? "Amount exceeds your available " + collateralName + "."
    : "";
}

function drawCheckpoints() {
  if (!state?.outcome) return;
  const canvas = el("price-chart");
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height) return;
  const ratio = window.devicePixelRatio || 1;
  const key = [state.opening, state.closing, width, height, ratio].join();
  if (key === chartKey) return;
  chartKey = key;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  const change = Math.sign(state.closing - state.opening);
  const openingY = height * (0.5 + change * 0.22);
  const closingY = height * (0.5 - change * 0.22);
  const pad = 12;
  const theme = getComputedStyle(canvas);
  const accent = theme
    .getPropertyValue(state.outcome === 1 ? "--brand-lime" : "--brand-negative")
    .trim();
  const line = ctx.createLinearGradient(pad, 0, width - pad, 0);
  line.addColorStop(0, theme.getPropertyValue("--brand-violet").trim());
  line.addColorStop(1, accent);

  ctx.beginPath();
  ctx.strokeStyle = line;
  ctx.lineWidth = 1.5;
  ctx.moveTo(pad, openingY);
  ctx.lineTo(width - pad, closingY);
  ctx.stroke();

  ctx.fillStyle = accent;
  for (const [x, y] of [
    [pad, openingY],
    [width - pad, closingY],
  ]) {
    ctx.beginPath();
    ctx.arc(x, y, 9, 0, 2 * Math.PI);
    ctx.globalAlpha = 0.2;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
    ctx.globalAlpha = 1;
    ctx.fill();
  }
}

function renderCreateControls() {
  const issue =
    signer && walletFunds ? chain.openingFundingIssue(walletFunds) : "";
  const hint =
    issue ||
    `Opening liquidity is ${openingLiquidity} ${collateralName}. You also need ${mainnet ? "SOL" : "devnet SOL"} for account costs and fees.`;
  const status = el("create-status");
  if (status.textContent !== hint) status.textContent = hint;
  el("create-funds").hidden = mainnet || !issue;
  el("create-funds").disabled = busy;
  el("create").hidden = !signer;
  el("create-label").textContent =
    `Open a round · ${openingLiquidity} ${collateralName}`;
}

function render() {
  const remaining = state ? Math.max(0, state.expiry - seconds()) : 0;
  const expired = Boolean(state && remaining === 0);
  const outcome = state?.outcome;
  const winner = outcome === 1 ? "YES" : "NO";
  const label = !state
    ? lookingUpMarket
      ? "CHECKING " + network.toUpperCase()
      : marketLookupFailed
        ? "MARKET UNAVAILABLE"
        : "NO MARKET YET"
    : outcome
      ? "RESOLVED · " + winner
      : expired
        ? "PENDING PROOF"
        : "TRADING OPEN";
  const marketPhase = state
    ? phase(state)
    : lookingUpMarket
      ? "loading"
      : "empty";
  if (el("phase").textContent !== label) el("phase").textContent = label;
  el("phase").dataset.phase = marketPhase;
  el("question").closest(".market").dataset.phase = marketPhase;
  el("opening").textContent = state ? usd.format(state.opening) : "—";
  el("opening-time").hidden = !state;
  el("opening-time").textContent = state
    ? "Pyth update at " + time(state.openingTime)
    : "";
  el("countdown").textContent = state
    ? String(Math.floor(remaining / 60)).padStart(2, "0") +
      ":" +
      String(remaining % 60).padStart(2, "0")
    : "—";
  el("countdown-label").textContent = expired ? "Trading closed" : "Time left";
  el("timer-note").textContent = expired
    ? time(state.expiry)
    : "Until trading closes";
  el("closing-board").hidden = !outcome;
  el("timer-board").hidden = Boolean(outcome);
  el("live-timeline").hidden = Boolean(outcome);
  el("checkpoint-chart").hidden = !outcome;
  if (outcome) {
    const change = state.closing - state.opening;
    const percent = state.opening ? (change / state.opening) * 100 : 0;
    const sign = change > 0 ? "+" : "";
    el("closing").textContent = usd.format(state.closing);
    el("price-change").textContent =
      change && Math.abs(percent) < 0.001
        ? (change > 0 ? "Up" : "Down") + " <0.001% from open"
        : sign + percent.toFixed(3) + "% from open";
    el("price-change").dataset.direction = change < 0 ? "down" : "up";
    drawCheckpoints();
  }
  const duration = state ? state.expiry - state.start : 0;
  el("progress").style.width =
    (duration > 0 ? Math.max(0, 100 * (1 - remaining / duration)) : 0) + "%";
  el("started").textContent = state
    ? "OPENED " + time(state.start)
    : "MARKET OPENS";
  el("expiry").textContent = state
    ? "EXPIRES " + time(state.expiry)
    : "SETTLEMENT";
  el("question").textContent = state
    ? "Will SOL finish above its opening price?"
    : "Will SOL go up in five minutes?";
  el("market-prices").hidden = !state;
  el("live-timeline").hidden = !state || Boolean(outcome);
  el("market-links").hidden = !state;
  el("market-empty").hidden = Boolean(state);
  el("market-empty-message").textContent =
    "Pick YES for above the opening price, or NO for at or below.";
  const walletLabel = signer
    ? signer.publicKey.toBase58().slice(0, 4) +
      "…" +
      signer.publicKey.toBase58().slice(-4) +
      " · Disconnect"
    : "Connect wallet ↗";
  if (el("wallet").textContent.trim() !== walletLabel)
    el("wallet").textContent = walletLabel;
  el("wallet").dataset.connected = String(Boolean(signer));
  el("wallet").disabled = busy;
  el("fund-wallet").disabled = busy;
  el("wallet-choice").hidden = walletChoices.length < 2 || Boolean(signer);
  const unavailable = busy || !state || !signer;
  el("load").disabled = busy;
  el("create").disabled = busy;
  renderCreateControls();
  const open = Boolean(state && !expired && !outcome);
  const receipt =
    signer &&
    state &&
    lastPrediction?.wallet.equals(signer.publicKey) &&
    lastPrediction.address.equals(state.address)
      ? lastPrediction
      : undefined;
  const placed =
    open &&
    Boolean(signer) &&
    !addingToRound &&
    Boolean(receipt || holdings.some((amount) => amount > 0));
  const choosing = open && !placed;
  const lobby = !state && !lookingUpMarket;
  const nextAvailable = lobby && Boolean(nextOpenRound());
  const lookupFailed = lobby && (marketLookupFailed || directoryFailed);
  const starting = lobby && !nextAvailable && !lookupFailed;
  const openingIssue =
    starting && signer && walletFunds
      ? chain.openingFundingIssue(walletFunds)
      : "";
  const tradeNeedsFunds =
    choosing &&
    signer &&
    walletFunds &&
    (walletFunds.usdc === 0 || walletFunds.sol === 0);
  const getFunds = !mainnet && (openingIssue || tradeNeedsFunds);
  const claimable = outcome ? holdings[outcome - 1] : 0;

  el("trade-heading").textContent = choosing
    ? "Pick a side"
    : outcome
      ? "Round result"
      : "Next prediction";
  el("trade-fields").hidden = !choosing;
  el("trade-options").hidden = !choosing;
  el("ticket-state").hidden = choosing;
  el("ticket-state").dataset.phase = marketPhase;
  el("ticket-mark").textContent = placed
    ? "✓"
    : outcome
      ? outcome === 1
        ? "↗"
        : "↘"
      : expired
        ? "◷"
        : "≋";
  el("ticket-label").textContent = placed
    ? "Position confirmed"
    : outcome
      ? "Round resolved"
      : expired
        ? "Awaiting Pyth proof"
        : "SOL/USD · 5 min";
  el("ticket-title").textContent = placed
    ? receipt
      ? receipt.side.toUpperCase() + " prediction placed"
      : "You’re in this round"
    : outcome
      ? winner + " wins"
      : expired
        ? "Trading closed"
        : lookingUpMarket
          ? "Finding a round…"
          : nextAvailable
            ? "A round is open"
            : lookupFailed
              ? "Couldn’t find a round"
              : "Ready for the next round?";
  el("ticket-copy").textContent = placed
    ? "Come back for the result after the countdown ends."
    : outcome
      ? signer
        ? claimable > 0
          ? qty.format(claimable) +
            " " +
            collateralName +
            " available to claim."
          : "This wallet has no winning shares in this round."
        : "Connect your wallet to check for a payout."
      : expired
        ? "You can play again while this round waits for settlement."
        : lookupFailed
          ? "Check for an open round again."
          : starting
            ? openingIssue ||
              `Start a five-minute round with ${openingLiquidity} ${collateralName} in starting liquidity.`
            : "";

  el("next-round").hidden = !(
    placed ||
    expired ||
    nextAvailable ||
    lookupFailed
  );
  el("next-round").disabled = busy;
  el("next-round-label").textContent = placed
    ? "Play another round"
    : expired
      ? "Play again"
      : nextAvailable
        ? "Join open round"
        : "Check again";
  el("ticket-start").hidden = !starting || !signer || Boolean(getFunds);
  el("ticket-start").disabled = busy || Boolean(openingIssue);
  el("ticket-start-label").textContent =
    `Start a round · ${openingLiquidity} ${collateralName}`;
  el("ticket-funds").hidden = !getFunds;
  el("ticket-funds").disabled = busy;
  el("wallet-hint").hidden = Boolean(signer) || !(choosing || starting);
  el("add-prediction").hidden = !placed;
  el("add-prediction").disabled = busy;
  el("ticket-proof").hidden = !expired;
  el("ticket-proof").firstChild.textContent = outcome
    ? "View settlement "
    : "Settle this round ";
  el("position").hidden = !state || (!signer && !choosing);
  const selection = side?.toUpperCase();
  const quote = currentQuote();
  el("trade-label").textContent = quote
    ? `Predict ${selection} · ${qty.format(quote.amount / 1e6)} ${collateralName}`
    : selection
      ? `Predict ${selection}`
      : "Pick YES or NO";
  el("trade").hidden = !choosing || !signer || Boolean(getFunds);
  el("claim").hidden = !signer || !outcome || !claimable;
  el("yes").setAttribute("aria-pressed", String(side === "yes"));
  el("no").setAttribute("aria-pressed", String(side === "no"));
  el("yes").disabled = busy;
  el("no").disabled = busy;
  el("trade-balance").hidden = !walletFunds;
  el("trade-balance").textContent = walletFunds
    ? qty.format(walletFunds.usdc) + " " + collateralName + " available"
    : "";
  const invalidAmount = state && !expired ? amountError() : "";
  el("amount-error").hidden = !invalidAmount;
  if (el("amount-error").textContent !== invalidAmount)
    el("amount-error").textContent = invalidAmount;
  el("amount").setAttribute("aria-invalid", String(Boolean(invalidAmount)));
  for (const button of amountPresets) {
    button.disabled = busy;
    if (button.dataset.amount === "max")
      button.hidden = !(walletFunds?.usdc > 0);
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.amount === el("amount").value),
    );
  }
  el("quote-output").textContent = quote
    ? qty.format(quote.output / 1e6) + " " + side.toUpperCase()
    : "—";
  el("quote-minimum").textContent = quote
    ? qty.format(quote.minimum / 1e6)
    : "—";
  el("trade").disabled =
    unavailable ||
    expired ||
    Boolean(outcome) ||
    !quote ||
    Boolean(invalidAmount);
  el("claim").disabled = unavailable || !outcome || !(claimable > 0);
  el("settle").disabled = unavailable || !expired || Boolean(outcome);
  el("wrong").disabled = el("settle").disabled;
  el("proof-buttons").hidden = !signer || !expired || Boolean(outcome);
  el("settle").hidden = !signer;
  el("wrong").hidden = mainnet || !signer;
  el("verify-pasted").disabled = el("settle").disabled;
  el("pasted-proof").hidden = !signer || !expired || Boolean(outcome);
  el("proof-receipt").hidden = !state?.proofHash;
  el("proof-hash").textContent = state?.proofHash ?? "";
  el("position").textContent =
    state && signer && holdings.some((amount) => amount > 0)
      ? qty.format(holdings[0]) +
        " YES / " +
        qty.format(holdings[1]) +
        " NO" +
        (outcome
          ? " · " +
            qty.format(holdings[outcome - 1]) +
            " " +
            collateralName +
            " claimable"
          : "")
      : "Winning shares redeem for 1 " + collateralName + " each.";
  el("proof-mark").textContent = outcome ? "✓" : expired ? "◷" : "◎";
  el("proof-state").textContent = outcome
    ? "Pyth verified · " + winner
    : expired
      ? "Awaiting a matching proof"
      : "Settlement rule";
  el("proof-description").textContent = outcome
    ? usd.format(state.closing) +
      " published at " +
      zonedTime.format(state.proofTime * 1000) +
      ". Predict resolved " +
      winner +
      "."
    : state
      ? "Anyone can submit the signed SOL/USD price for " +
        zonedTime.format(state.expiry * 1000) +
        ", the locked expiry second."
      : "The signed SOL/USD price at the exact expiry second decides the outcome. Anyone can submit it.";
}

function setAccount(wallet, account) {
  if (
    !account?.chains.includes(cluster) ||
    !account.features.includes("solana:signTransaction") ||
    !wallet.features[
      "solana:signTransaction"
    ]?.supportedTransactionVersions.includes(0)
  ) {
    signer = undefined;
    return;
  }
  signer = {
    publicKey: new PublicKey(account.publicKey),
    async signTransaction(transaction) {
      const [result] = await wallet.features[
        "solana:signTransaction"
      ].signTransaction({
        account,
        chain: cluster,
        transaction: transaction.serialize(),
      });
      return VersionedTransaction.deserialize(result.signedTransaction);
    },
  };
}

async function refresh() {
  if (!state || refreshing) return;
  const address = state.address;
  const wallet = signer;
  refreshing = true;
  try {
    const [next, balances] = await Promise.all([
      chain.readMarket(address),
      wallet ? chain.positions(address, wallet.publicKey) : [0, 0],
    ]);
    if (state?.address.equals(address)) {
      state = next;
      if (wallet === signer) holdings = balances;
      render();
    }
  } finally {
    refreshing = false;
  }
}

async function load(address, destination) {
  const market = await chain.readMarket(address);
  const balances = signer
    ? await chain.positions(address, signer.publicKey)
    : [0, 0];
  if (!state?.address.equals(address)) resetPredictionDraft();
  state = market;
  holdings = balances;
  el("market-explorer").href = chain.explorer("address", state.address);
  el("rule-explorer").href = chain.explorer("address", state.ruleAddress);
  el("address").value = address.toBase58();
  const url = destination ?? new URL(location.href);
  url.searchParams.set("market", address.toBase58());
  if (destination && url.href !== location.href)
    history.pushState(null, "", url);
  else history.replaceState(null, "", url);
  updateNavigation();
  renderRounds();
  renderPortfolio();
}

function resetPredictionDraft() {
  side = undefined;
  addingToRound = false;
  el("amount").value = "1";
  el("trade-options").open = false;
  el("play-error").hidden = true;
  el("play-error-details").hidden = true;
}

function focusPrediction() {
  render();
  const heading = el("trade-heading");
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: "start" });
}

async function action(
  message,
  callback,
  showResult = true,
  playFeedback = false,
) {
  if (busy) return;
  if (playFeedback) {
    el("play-error").hidden = true;
    el("play-error-details").hidden = true;
    el("play-progress").hidden = false;
    el("play-progress").textContent = message;
  }
  busy = true;
  render();
  status(message);
  try {
    const result = await callback();
    status(result);
    if (showResult) toast(result);
  } catch (error) {
    const description =
      error instanceof Error ? error.message || error.name : String(error);
    status(description, true);
    if (error?.transactionDetails) {
      el("transaction-logs").textContent = error.transactionDetails;
      el("transaction-details").hidden = false;
      el("activity-alert").hidden = location.hash === "#activity-view";
    }
    if (showResult) toast(description, true);
    if (playFeedback) {
      el("play-error").textContent = description;
      el("play-error").hidden = false;
      el("play-error-details").hidden = !error?.transactionDetails;
    }
  } finally {
    if (playFeedback) el("play-progress").hidden = true;
    busy = false;
    render();
  }
}

function requireWallet() {
  if (!signer)
    throw new Error(
      "Connect a wallet that supports Solana " + network + " first.",
    );
  return signer;
}

el("wallet").onclick = () =>
  action(
    "Opening wallet…",
    async () => {
      el("create-error").hidden = true;
      if (signer && walletSession) {
        walletSession.unsubscribe?.();
        await walletSession.wallet.features[
          "standard:disconnect"
        ]?.disconnect();
        walletSession = undefined;
        signer = undefined;
        holdings = [0, 0];
        addingToRound = false;
        await refreshPortfolio();
        return "Wallet disconnected. Connect another wallet to continue.";
      }
      refreshWalletChoices();
      const wallet = walletChoices[el("wallet-choice").selectedIndex];
      if (!wallet)
        throw new Error(
          "No Solana Wallet Standard wallet found. Open this page in a browser with a compatible wallet.",
        );
      walletSession?.unsubscribe?.();
      const result = await wallet.features["standard:connect"].connect();
      const useAccount = (accounts) =>
        setAccount(
          wallet,
          accounts.find((account) => account.chains.includes(cluster)),
        );
      useAccount(result.accounts);
      walletSession = {
        wallet,
        unsubscribe: wallet.features["standard:events"]?.on(
          "change",
          ({ accounts }) => {
            if (!accounts) return;
            useAccount(accounts);
            el("create-error").hidden = true;
            holdings = [0, 0];
            addingToRound = false;
            walletFunds = undefined;
            portfolio = undefined;
            renderPortfolio();
            render();
            refresh().catch((error) => status(error.message, true));
            void refreshPortfolio();
          },
        ),
      };
      requireWallet();
      await Promise.all([refresh(), refreshPortfolio()]);
      return wallet.name + " connected on " + network + ".";
    },
    true,
    true,
  );

el("fund-wallet").onclick = () =>
  action(
    "Requesting devnet test funds…",
    async () => {
      el("create-error").hidden = true;
      const receipt = await chain.requestTestFunds(requireWallet().publicKey);
      onSent("Predict faucet receipt", receipt.signature);
      await refreshPortfolio();
      return "Test funds requested. Check the Explorer receipt for confirmation.";
    },
    true,
    true,
  );
el("create-funds").onclick = () => el("fund-wallet").click();
el("ticket-funds").onclick = () => el("fund-wallet").click();

async function copy(text, confirmation) {
  try {
    await navigator.clipboard.writeText(text);
    toast(confirmation);
  } catch {
    toast(
      "Clipboard unavailable. You can select and copy the value manually.",
      true,
    );
  }
}

el("share-market").onclick = () => {
  const url = new URL(location.href);
  url.hash = "";
  void copy(url.href, "Round link copied.");
};
el("copy-proof").onclick = () =>
  void copy(state.proofHash, "Proof hash copied.");
el("copy-transaction-logs").onclick = () =>
  void copy(el("transaction-logs").textContent, "Transaction details copied.");
el("play-error-details").onclick = () => {
  el("transaction-details").open = true;
};

el("round-filter").onchange = () => {
  roundLimit = 6;
  renderRounds();
};
el("more-rounds").onclick = () => {
  roundLimit += 6;
  renderRounds();
};
el("more-positions").onclick = () => {
  positionLimit += 6;
  renderPortfolio();
};

el("load-form").onsubmit = (event) => {
  event.preventDefault();
  action("Loading market from Solana…", async () => {
    const destination = new URL(location.href);
    destination.hash = "";
    await load(addressFrom(el("address").value, "market"), destination);
    focusPrediction();
    return "Market and locked settlement rule loaded from Solana.";
  });
};

function openRound(preferExisting = false) {
  if (!signer) {
    el("wallet").click();
    return;
  }
  return action(
    "Preparing the opening price…",
    async () => {
      const errorNotice = el("create-error");
      errorNotice.hidden = true;
      if (preferExisting) {
        const existing = nextOpenRound(await refreshDirectory());
        if (existing) {
          await load(existing.address);
          focusPrediction();
          return "Round ready. Pick YES or NO.";
        }
      }
      let market;
      try {
        const proof = preferExisting ? "" : el("opening-proof").value.trim();
        market = await chain.open(requireWallet(), onSent, proof || undefined);
      } catch (error) {
        errorNotice.textContent = error.message;
        errorNotice.hidden =
          preferExisting || el("create-status").textContent === error.message;
        throw error;
      }
      void refreshDirectory().catch(() => {});
      const destination = new URL(location.href);
      destination.hash = "";
      try {
        await load(market, destination);
      } catch {
        destination.searchParams.set("market", market.toBase58());
        history.replaceState(null, "", destination);
        el("address").value = market.toBase58();
        return "Round confirmed. Reload to open it, or choose Load in the setup panel.";
      }
      focusPrediction();
      return "Round open. Pick YES or NO.";
    },
    true,
    preferExisting,
  );
}

el("create").onclick = () => openRound();
el("ticket-start").onclick = () => openRound(true);
el("add-prediction").onclick = () => {
  addingToRound = true;
  side = undefined;
  render();
  el("yes").focus();
};

function findMarket(marketParam, showResult = true, advance = false) {
  return action(
    "Checking for an open round…",
    async () => {
      lookingUpMarket = true;
      try {
        let address;
        if (marketParam) {
          address = addressFrom(marketParam, "market");
          void refreshDirectory().catch(() => {});
        } else {
          if (advance && state && phase(state) === "open")
            skippedRound = state.address;
          address = nextOpenRound(await refreshDirectory())?.address;
        }
        marketLookupFailed = false;
        const destination = advance ? new URL(location.href) : undefined;
        if (destination) destination.hash = "";
        if (address) {
          await load(address, destination);
          if (advance) focusPrediction();
          return marketParam
            ? "Round loaded from Solana."
            : "Round ready. Pick YES or NO.";
        }

        state = undefined;
        holdings = [0, 0];
        resetPredictionDraft();
        const url = destination ?? new URL(location.href);
        url.searchParams.delete("market");
        if (destination && url.href !== location.href)
          history.pushState(null, "", url);
        else history.replaceState(null, "", url);
        updateNavigation();
        renderRounds();
        renderPortfolio();
        if (advance) focusPrediction();
        return "No other round is open. You can start one here.";
      } catch (error) {
        marketLookupFailed = true;
        throw error;
      } finally {
        lookingUpMarket = false;
      }
    },
    showResult,
    advance,
  );
}

el("next-round").onclick = () => findMarket(undefined, true, true);
el("play-nav").onclick = (event) => {
  if (
    !state ||
    phase(state) === "open" ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  void findMarket(undefined, false, true);
};

for (const choice of ["yes", "no"]) {
  el(choice).onclick = () => {
    side = choice;
    el("play-error").hidden = true;
    el("play-error-details").hidden = true;
    render();
  };
}

for (const button of amountPresets) {
  button.onclick = () => {
    const amount = button.dataset.amount;
    el("amount").value =
      amount === "max" ? String(Number(walletFunds.usdc.toFixed(6))) : amount;
    render();
  };
}

el("amount").oninput = render;
el("slippage").onchange = render;
el("trade").onclick = () =>
  action(
    "Preparing your prediction…",
    async () => {
      const quote = currentQuote();
      if (!quote) throw new Error("Choose YES or NO and enter a valid amount.");
      const wallet = requireWallet();
      const round = state;
      const choice = side;
      await chain.trade(
        wallet,
        round,
        choice,
        quote.amount,
        quote.minimum,
        onSent,
      );
      lastPrediction = {
        address: round.address,
        wallet: wallet.publicKey,
        side: choice,
      };
      addingToRound = false;
      await Promise.allSettled([refresh(), refreshPortfolio()]);
      focusPrediction();
      return choice.toUpperCase() + " prediction confirmed.";
    },
    true,
    true,
  );

el("wrong").onclick = () =>
  action("Fetching a genuine pre-expiry Pyth update…", async () => {
    await chain.settle(requireWallet(), state, true, onSent);
    return "Rejected on devnet. The signed price was published before expiry. The market is pending.";
  });

el("settle").onclick = () =>
  action("Fetching the signed price at expiry…", async () => {
    await chain.settle(requireWallet(), state, false, onSent);
    await refresh();
    void refreshDirectory().catch(() => {});
    return "Pyth proof accepted and Predict settlement confirmed.";
  });

el("proof-form").onsubmit = (event) => {
  event.preventDefault();
  action("Verifying the signed Pyth proof…", async () => {
    const proof = el("proof-value").value;
    await chain.settle(requireWallet(), state, false, onSent, proof);
    await refresh();
    void refreshDirectory().catch(() => {});
    return "Pyth proof accepted and Predict settlement confirmed.";
  });
};

el("claim").onclick = () =>
  action("Preparing the Predict payout…", async () => {
    await chain.claim(requireWallet(), state, onSent);
    await Promise.all([refresh(), refreshPortfolio()]);
    return "Predict payout confirmed.";
  });

if (mainnet) {
  el("network-name").textContent = "Mainnet";
  el("network-note").textContent = "Solana mainnet · Real USDC";
  el("collateral-name").textContent = collateralName;
  el("setup-heading").textContent = "Manage mainnet rounds";
  el("test-funds-link").hidden = true;
}
registry.on("register", refreshWalletChoices);
registry.on("unregister", refreshWalletChoices);
refreshWalletChoices();
renderRounds();
renderPortfolio();
render();
findMarket(new URL(location.href).searchParams.get("market"), false);
window.addEventListener("popstate", () => {
  const address = new URL(location.href).searchParams.get("market");
  if (address !== (state?.address.toBase58() ?? null))
    findMarket(address, false);
});
function updateNavigation() {
  const section =
    viewPanels.find((panel) => "#" + panel.id === location.hash)?.dataset
      .viewPanel ?? "play";
  for (const panel of viewPanels)
    panel.hidden = panel.dataset.viewPanel !== section;
  for (const link of navigationLinks) {
    if (link.dataset.nav === section)
      link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
  if (section === "activity-view") el("activity-alert").hidden = true;
  if (railCompact.matches) el("rail-tools").open = false;
  return viewPanels.find((panel) => panel.dataset.viewPanel === section);
}
function updateRail() {
  el("rail-tools").open = !railCompact.matches;
}
railCompact.addEventListener("change", updateRail);
window.addEventListener("hashchange", () => {
  const panel = updateNavigation();
  if (location.hash === "#question") return;
  const heading = panel.querySelector("h1, h2");
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
for (const link of document.querySelectorAll(".rail-secondary a"))
  link.addEventListener("click", () => {
    if (railCompact.matches && link.hash === location.hash) {
      el("rail-tools").open = false;
      el("rail-tools").querySelector("summary").focus();
    }
  });
updateRail();
updateNavigation();
new ResizeObserver(drawCheckpoints).observe(el("price-chart"));
setInterval(render, 1000);
setInterval(() => {
  if (!busy) refresh().catch((error) => status(error.message, true));
}, 8000);
setInterval(() => {
  if (!busy && !document.hidden) void refreshDirectory().catch(() => {});
}, 20000);
