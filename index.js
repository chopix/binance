import { Connection, PublicKey, LAMPORTS_PER_SOL, } from "@solana/web3.js";
import fs from "fs/promises";
import path from "path";

// --- CONFIG ---
const RPC_URL = "https://rpc.shyft.to?api_key=teYVIl2IqS40arty";
const WS_URL = "wss://rpc.shyft.to?api_key=teYVIl2IqS40arty";
const TELEGRAM_BOT_TOKEN = "8199740070:AAHzIRf6Z-kBCkSyq8U64EUrtgRnY6xyL64"; 
const TELEGRAM_CHAT_ID = "740207590"; // optional: owner chat id

// Subscribers storage (all users who pressed /start)
const SUBSCRIBERS_FILE = path.resolve(process.cwd(), "subscribers.json");
let Subscribers = new Set();
let LastUpdateId = null; // for Telegram getUpdates offset

async function loadSubscribers() {
    try {
        const raw = await fs.readFile(SUBSCRIBERS_FILE, "utf8");
        const data = JSON.parse(raw);
        if (Array.isArray(data.subscribers)) {
            Subscribers = new Set(data.subscribers);
        }
        if (typeof data.lastUpdateId === "number") {
            LastUpdateId = data.lastUpdateId;
        }
    } catch (e) {
        // file may not exist on first run
        Subscribers = new Set();
        LastUpdateId = null;
    }
}

async function saveSubscribers() {
    const payload = {
        subscribers: Array.from(Subscribers),
        lastUpdateId: LastUpdateId ?? null,
    };
    try {
        await fs.writeFile(SUBSCRIBERS_FILE, JSON.stringify(payload, null, 2), "utf8");
    } catch (e) {
        console.error("Failed to write subscribers file:", e);
    }
}

async function addSubscriber(chatId) {
    if (!Subscribers.has(chatId)) {
        Subscribers.add(chatId);
        await saveSubscribers();
        console.log(`[TG] New subscriber: ${chatId}`);
    }
}

const BINANCE_WALLET = new PublicKey("5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9");

const MONITOR_AMOUNT_SOL = 0.999;
const MONITOR_AMOUNT_LAMPORTS = Math.round(MONITOR_AMOUNT_SOL * LAMPORTS_PER_SOL);
const FOLLOW_UP_MIN_SOL = 10;
const FOLLOW_UP_MAX_SOL = 50;
const TRACKING_DURATION_MS = 15 * 60 * 1000;

const NOTIFICATIONS_MODE = 1;

const connection = new Connection(RPC_URL, {
    commitment: "confirmed",
    wsEndpoint: WS_URL
});


const activeTrackers = new Set();
console.log(`Starting Solana Binance Watcher...`);
console.log(`Node: ${RPC_URL}`);
console.log(`WS: ${WS_URL}`);
console.log(`Target Amount: ${MONITOR_AMOUNT_SOL} SOL`);
console.log(`Notification Mode: ${NOTIFICATIONS_MODE === 0 ? "Verbose" : "Quiet"}`);

async function sendTelegramTo(chatId, message) {
    if (!TELEGRAM_BOT_TOKEN || TELEGRAM_BOT_TOKEN === "bot_token") return;
    try {
        const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                chat_id: chatId,
                text: message,
                parse_mode: "HTML",
                disable_web_page_preview: true
            })
        });
        if (!response.ok) {
            const errorText = await response.text();
            console.error(`Failed to send to ${chatId}: ${response.status} ${response.statusText} - ${errorText}`);
        }
    } catch (error) {
        console.error(`Failed to send Telegram message to ${chatId}:`, error);
    }
}

async function sendToTelegram(message) {
    if (!TELEGRAM_BOT_TOKEN || TELEGRAM_BOT_TOKEN === "bot_token") return;

    // Combine subscribers + owner (if provided) into a unique set
    const targets = new Set(Array.from(Subscribers));
    if (TELEGRAM_CHAT_ID && TELEGRAM_CHAT_ID !== "chat_id") targets.add(TELEGRAM_CHAT_ID);

    // No targets? Nothing to do
    if (targets.size === 0) return;

    for (const chatId of targets) {
        await sendTelegramTo(chatId, message);
    }
}

async function notify(message) {
    console.log(`[ALERT] ${message}`);
    await sendToTelegram(message);
}

async function getLatestTxDetails(addressStr) {
    try {
        // Wait a brief moment to ensure indexer catches up if called immediately after balance change
        await new Promise(r => setTimeout(r, 2000));
        
        const signatures = await connection.getSignaturesForAddress(new PublicKey(addressStr), { limit: 1 });
        if (signatures.length === 0) return null;
        
        const sig = signatures[0].signature;
        const tx = await connection.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
        if (!tx) return null;
        
        let sender = "Unknown";
        let amount = 0;
        
        // Look for system transfer to this address
        const instructions = tx.transaction.message.instructions;
        for (const ix of instructions) {
             if (ix.program === "system" && ix.parsed && ix.parsed.type === "transfer") {
                 const info = ix.parsed.info;
                 if (info.destination === addressStr) {
                     sender = info.source;
                     amount = info.lamports / LAMPORTS_PER_SOL;
                     // Keep looking, maybe there's a later instruction? Usually first match is fine for simple transfers.
                     break; 
                 }
             }
        }
        
        return { signature: sig, sender, amount };
    } catch (e) {
        console.error("Error fetching tx details:", e);
        return null;
    }
}

function formatTargetMessage(destAddr, txDetails) {
    const destShort = destAddr.slice(0, 4) + "..." + destAddr.slice(-4); 
    const senderShort = txDetails.sender !== "Unknown" 
        ? txDetails.sender.slice(0, 4) + "..." + txDetails.sender.slice(-4)
        : "Unknown";
    
    // Links
    const txLink = `https://solscan.io/tx/${txDetails.signature}`;
    const accLink = `https://solscan.io/account/${destAddr}?exclude_amount_zero=true&remove_spam=true#transfers`;
    const senderLink = `https://solscan.io/account/${txDetails.sender}?exclude_amount_zero=true&remove_spam=true#transfers`;
    
    return `💸 <a href="${txLink}">TRANSFER</a>
🔹 <a href="${accLink}">${destShort}</a>

<a href="${senderLink}">${senderShort}</a> transferred ${txDetails.amount} SOL to 🔹<a href="${accLink}">${destShort}</a>`;
}

async function isFreshWallet(address, currentSig) {
    try {
        const signatures = await connection.getSignaturesForAddress(address, { limit: 5 });
        if (signatures.length > 2)
            return false;
        const firstSig = signatures[0];
        if (signatures.length === 1 && firstSig && firstSig.signature === currentSig)
            return true;
        const oldest = signatures[signatures.length - 1];
        if (oldest && oldest.signature === currentSig)
            return true;
        return false;
    }
    catch (error) {
        console.error(`Error checking freshness for ${address.toBase58()}:`, error);
        return false;
    }
}

async function trackWallet(address) {
    const addressStr = address.toBase58();
    if (activeTrackers.has(addressStr))
        return;
    activeTrackers.add(addressStr);
    
    console.log(`[TRACKING] Started monitoring fresh wallet: ${addressStr} for 15 minutes...`);
    if (NOTIFICATIONS_MODE === 0) {
        sendToTelegram(`[TRACKING] Started monitoring fresh wallet: ${addressStr} for 15 minutes...`);
    }

    const startTime = Date.now();
    let subscriptionId = null;
    let timer = null;

    const cleanup = async () => {
        if (timer) clearTimeout(timer);
        if (subscriptionId !== null) {
            await connection.removeAccountChangeListener(subscriptionId);
        }
        activeTrackers.delete(addressStr);
        console.log(`[TRACKING] Stopped monitoring ${addressStr}`);
        if (NOTIFICATIONS_MODE === 0) {
            sendToTelegram(`[TRACKING] Stopped monitoring ${addressStr}`);
        }
    };
    
    timer = setTimeout(cleanup, TRACKING_DURATION_MS);
    
    let lastBalance = await connection.getBalance(address);
    subscriptionId = connection.onAccountChange(address, async (accountInfo, context) => {
        const newBalance = accountInfo.lamports;

        if (newBalance === 0) {
             console.log(`[STOP] Wallet ${addressStr} balance is 0. Stopping.`);
             if (NOTIFICATIONS_MODE === 0) sendToTelegram(`[STOP] Wallet ${addressStr} balance is 0. Stopping.`);
             cleanup();
             return;
        }

        const diff = newBalance - lastBalance;
        const diffSol = diff / LAMPORTS_PER_SOL;
        lastBalance = newBalance;
        
        console.log(`[ACTIVITY] ${addressStr} balance changed by ${diffSol} SOL. New Balance: ${newBalance / LAMPORTS_PER_SOL}`);
        if (NOTIFICATIONS_MODE === 0) {
            sendToTelegram(`[ACTIVITY] ${addressStr} balance changed by ${diffSol} SOL. New Balance: ${newBalance / LAMPORTS_PER_SOL}`);
        }
        
        if (diffSol >= FOLLOW_UP_MIN_SOL && diffSol <= FOLLOW_UP_MAX_SOL) {
            console.log(`[TARGET] ${addressStr} received target amount ${diffSol} SOL. Fetching details...`);
            const details = await getLatestTxDetails(addressStr);
            if (details) {
                const msg = formatTargetMessage(addressStr, details);
                await notify(msg);
            } else {
                // Fallback if details fetch fails
                const msg = `🎯 TARGET DETECTED (Details failed)!\nWallet: ${addressStr}\nReceived: ${diffSol.toFixed(4)} SOL`;
                await notify(msg);
            }
        }
    }, "confirmed");
}

async function processTransaction(signature) {
    try {
        const tx = await connection.getParsedTransaction(signature, {
            maxSupportedTransactionVersion: 0,
            commitment: "confirmed"
        });
        
        if (!tx || !tx.meta || tx.meta.err) return;

        const instructions = tx.transaction.message.instructions;
        for (const ix of instructions) {
            if ("program" in ix && ix.program === "system" && ix.parsed && ix.parsed.type === "transfer") {
                const transferInfo = ix.parsed.info;
                if (transferInfo.source === BINANCE_WALLET.toBase58()) {
                    const amountLamports = transferInfo.lamports;
                    if (amountLamports === MONITOR_AMOUNT_LAMPORTS) {
                        const destination = transferInfo.destination;

                        // Check pre-balances to ensure wallet was empty (first replenishment)
                        const accountKeys = tx.transaction.message.accountKeys;
                        const destIndex = accountKeys.findIndex(k => k.pubkey.toBase58() === destination);
                        if (destIndex !== -1) {
                            const preBalance = tx.meta.preBalances[destIndex];
                            if (preBalance > 0) {
                                console.log(`[SKIP] Wallet ${destination} is not fresh (pre-balance: ${preBalance}).`);
                                return;
                            }
                        }

                        console.log(`[MATCH] Found 0.999 SOL transfer to ${destination} (Sig: ${signature})`);
                        if (NOTIFICATIONS_MODE === 0) {
                            sendToTelegram(`[MATCH] Found 0.999 SOL transfer to ${destination} (Sig: ${signature})`);
                        }
                        
                        const destPubkey = new PublicKey(destination);
                        const fresh = await isFreshWallet(destPubkey, signature);
                        if (fresh) {
                            console.log(`[FRESH] Wallet ${destination} is fresh! Starting tracker.`);
                            if (NOTIFICATIONS_MODE === 0) sendToTelegram(`[FRESH] Wallet ${destination} is fresh! Starting tracker.`);
                            trackWallet(destPubkey).catch(err => console.error(err));
                        }
                        else {
                            console.log(`[SKIP] Wallet ${destination} is not fresh.`);
                            if (NOTIFICATIONS_MODE === 0) sendToTelegram(`[SKIP] Wallet ${destination} is not fresh.`);
                        }
                    }
                }
            }
        }
    } catch (e) {
        console.error(`Error processing transaction ${signature}:`, e);
    }
}

async function startBinanceMonitoring() {
    let lastProcessedSignature = null;
    let isProcessing = false;

    try {
        const initialSigs = await connection.getSignaturesForAddress(BINANCE_WALLET, { limit: 1 });
        if (initialSigs.length > 0) {
            lastProcessedSignature = initialSigs[0].signature;
            console.log(`Initial signature set: ${lastProcessedSignature}`);
        }
    } catch (e) {
        console.error("Error fetching initial signature:", e);
    }

    console.log("Listening for Binance wallet updates via WebSocket (accountSubscribe)...");
    
    connection.onAccountChange(
        BINANCE_WALLET,
        async (accountInfo, context) => {
            if (isProcessing) return;
            isProcessing = true;
            try {
                const options = { limit: 20 };
                if (lastProcessedSignature) {
                    options.until = lastProcessedSignature;
                }
                
                const signatures = await connection.getSignaturesForAddress(BINANCE_WALLET, options);
                
                if (signatures.length === 0) return;
                
                lastProcessedSignature = signatures[0].signature;
                
                // Process concurrently (fire and forget)
                signatures.forEach(sigInfo => {
                     processTransaction(sigInfo.signature).catch(e => console.error(`Error processing ${sigInfo.signature}:`, e));
                });
                
            } catch (e) {
                console.error("Error in account change handler:", e);
            } finally {
                isProcessing = false;
            }
        },
        "confirmed"
    );
}

// Telegram polling: collect subscribers who press /start
async function startTelegramPolling() {
    if (!TELEGRAM_BOT_TOKEN || TELEGRAM_BOT_TOKEN === "bot_token") {
        console.warn("Telegram bot token is not set. Skipping Telegram polling.");
        return;
    }

    await loadSubscribers();

    const baseUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;

    async function pollOnce() {
        try {
            const params = new URLSearchParams();
            if (LastUpdateId !== null) params.set("offset", String(LastUpdateId + 1));
            params.set("timeout", "50");
            params.set("allowed_updates", JSON.stringify(["message"]));

            const res = await fetch(`${baseUrl}/getUpdates?${params.toString()}`, { method: "GET" });
            if (!res.ok) {
                const t = await res.text();
                throw new Error(`${res.status} ${res.statusText}: ${t}`);
            }
            const data = await res.json();
            if (data.result && Array.isArray(data.result)) {
                for (const upd of data.result) {
                    LastUpdateId = upd.update_id;
                    const msg = upd.message;
                    if (!msg) continue;
                    const chatId = String(msg.chat.id);
                    const text = (msg.text || "").trim();
                    const isStart = text === "/start" || (Array.isArray(msg.entities) && msg.entities.some(e => e.type === "bot_command" && text.startsWith("/start")));
                    if (isStart) {
                        await addSubscriber(chatId);
                        // Send welcome to this specific user only
                        await sendTelegramTo(chatId, "Вы подписаны на уведомления. Буду присылать новые сигналы сюда.");
                    }
                }
                // persist last update id
                await saveSubscribers();
            }
        } catch (e) {
            console.error("Telegram polling error:", e);
            // backoff
            await new Promise(r => setTimeout(r, 3000));
        }
    }

    // Continuous long polling loop
    (async function loop() {
        while (true) {
            await pollOnce();
        }
    })().catch(err => console.error("Polling loop error:", err));
}

startTelegramPolling().catch(console.error);
startBinanceMonitoring().catch(console.error);
