/**
 * Central Bank of Nigeria (CBN) NUBAN Check-Digit Predictor & Bank Ranker
 * Ported directly from Proxim's production NIBSS auto-detection engine (`src/nuban.js`).
 *
 * Narrows 37+ Nigerian commercial banks, fintech wallets, and MFBs down to the exact
 * mathematically valid candidate banks for any 10-digit account number — 100% offline.
 */

const WEIGHTS_12 = [3, 7, 3, 3, 7, 3, 3, 7, 3, 3, 7, 3];
const WEIGHTS_15 = [3, 7, 3, 3, 7, 3, 3, 7, 3, 3, 7, 3, 3, 7, 3];

export const NIGERIAN_BANK_CATALOG = [
  { name: "OPay", aliases: ["opay", "opay digital", "paycom"], cbnCodes: ["999992", "100004"], nipCode: "100004", isPhoneWallet: true },
  { name: "PalmPay", aliases: ["palmpay", "palm pay"], cbnCodes: ["999991", "100033"], nipCode: "100033", isPhoneWallet: true },
  { name: "Moniepoint MFB", aliases: ["moniepoint", "monie point", "teamapt"], cbnCodes: ["50515"], nipCode: "090405", isPhoneWallet: true },
  { name: "Kuda Bank", aliases: ["kuda", "kuda mfb"], cbnCodes: ["50211", "090267"], nipCode: "090267", isPhoneWallet: false },
  { name: "GTBank", aliases: ["gtbank", "gt bank", "gtb", "gtco", "guaranty trust"], cbnCodes: ["058"], nipCode: "000013", isPhoneWallet: false },
  { name: "Access Bank", aliases: ["access", "access bank", "diamond"], cbnCodes: ["044", "063"], nipCode: "000014", isPhoneWallet: false },
  { name: "Zenith Bank", aliases: ["zenith", "zenith bank"], cbnCodes: ["057"], nipCode: "000015", isPhoneWallet: false },
  { name: "UBA", aliases: ["uba", "united bank for africa"], cbnCodes: ["033"], nipCode: "000004", isPhoneWallet: false },
  { name: "First Bank", aliases: ["first bank", "firstbank", "fbn"], cbnCodes: ["011"], nipCode: "000016", isPhoneWallet: false },
  { name: "Fidelity Bank", aliases: ["fidelity"], cbnCodes: ["070"], nipCode: "000007", isPhoneWallet: false },
  { name: "FCMB", aliases: ["fcmb", "first city monument"], cbnCodes: ["214"], nipCode: "000003", isPhoneWallet: false },
  { name: "Stanbic IBTC", aliases: ["stanbic", "ibtc"], cbnCodes: ["221"], nipCode: "000012", isPhoneWallet: false },
  { name: "Wema Bank", aliases: ["wema", "alat", "flutterwave wema"], cbnCodes: ["035"], nipCode: "000017", isPhoneWallet: false },
  { name: "Flutterwave MFB", aliases: ["flutterwave", "flutterwave mfb", "ok mfb", "orokam"], cbnCodes: ["090567"], nipCode: "090567", isPhoneWallet: false },
  { name: "Sterling Bank", aliases: ["sterling"], cbnCodes: ["232"], nipCode: "000001", isPhoneWallet: false },
  { name: "Polaris Bank", aliases: ["polaris", "skye"], cbnCodes: ["076"], nipCode: "000008", isPhoneWallet: false },
  { name: "Union Bank", aliases: ["union bank", "union"], cbnCodes: ["032"], nipCode: "000018", isPhoneWallet: false },
  { name: "Ecobank", aliases: ["ecobank"], cbnCodes: ["050"], nipCode: "000010", isPhoneWallet: false },
  { name: "Providus Bank", aliases: ["providus"], cbnCodes: ["101"], nipCode: "000023", isPhoneWallet: false },
  { name: "Keystone Bank", aliases: ["keystone"], cbnCodes: ["082"], nipCode: "000002", isPhoneWallet: false },
  { name: "Jaiz Bank", aliases: ["jaiz"], cbnCodes: ["301"], nipCode: "000006", isPhoneWallet: false },
  { name: "FairMoney MFB", aliases: ["fairmoney"], cbnCodes: ["51318"], nipCode: "090551", isPhoneWallet: false },
  { name: "VFD MFB", aliases: ["vfd", "vbank"], cbnCodes: ["566", "090110"], nipCode: "090110", isPhoneWallet: false },
  { name: "Globus Bank", aliases: ["globus"], cbnCodes: ["103"], nipCode: "000027", isPhoneWallet: false },
  { name: "Titan Trust Bank", aliases: ["titan", "titan trust", "paystack titan"], cbnCodes: ["102"], nipCode: "000025", isPhoneWallet: false },
  { name: "Parallex Bank", aliases: ["parallex"], cbnCodes: ["104"], nipCode: "000030", isPhoneWallet: false },
  { name: "PremiumTrust Bank", aliases: ["premium trust", "premiumtrust"], cbnCodes: ["105"], nipCode: "000031", isPhoneWallet: false },
  { name: "Unity Bank", aliases: ["unity bank", "unity"], cbnCodes: ["215"], nipCode: "000011", isPhoneWallet: false },
  { name: "Nombank MFB", aliases: ["nombank", "nom bank", "nomba", "jit"], cbnCodes: ["090645"], nipCode: "090645", isPhoneWallet: false },
  { name: "SafeHaven MFB", aliases: ["safehaven", "safe haven"], cbnCodes: ["090286"], nipCode: "090286", isPhoneWallet: false },
  { name: "9PSB (9Payment Service Bank)", aliases: ["9psb", "9payment", "9mobile psb"], cbnCodes: ["120001"], nipCode: "120001", isPhoneWallet: false },
  { name: "Carbon", aliases: ["carbon", "one finance"], cbnCodes: ["565"], nipCode: "100026", isPhoneWallet: false },
  { name: "Standard Chartered", aliases: ["standard chartered", "scb"], cbnCodes: ["068"], nipCode: "000021", isPhoneWallet: false },
  { name: "SunTrust Bank", aliases: ["suntrust"], cbnCodes: ["100"], nipCode: "000022", isPhoneWallet: false },
  { name: "TAJ Bank", aliases: ["taj", "taj bank"], cbnCodes: ["302"], nipCode: "000026", isPhoneWallet: false },
  { name: "Lotus Bank", aliases: ["lotus", "lotus bank"], cbnCodes: ["303"], nipCode: "000029", isPhoneWallet: false },
  { name: "Optimus Bank", aliases: ["optimus"], cbnCodes: ["107"], nipCode: "000036", isPhoneWallet: false },
  { name: "Rubies MFB", aliases: ["rubies", "highstreet"], cbnCodes: ["125"], nipCode: "090175", isPhoneWallet: false },
];

export function isValidNubanForCode(accountNumber, rawBankCode) {
  const acct = String(accountNumber || "").replace(/\D/g, "");
  const code = String(rawBankCode || "").replace(/\D/g, "");
  if (acct.length !== 10 || !code) return false;
  const serial = acct.slice(0, 9);
  const checkDigit = Number(acct[9]);

  if (code.length === 3) {
    const seq = `${code}${serial}`;
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(seq[i]) * WEIGHTS_12[i];
    return (10 - (sum % 10)) % 10 === checkDigit;
  }

  if (code.length === 5 || code.length === 6) {
    const six = code.length === 5 ? `9${code}` : code;
    const seq = `${six}${serial}`;
    let sum = 0;
    for (let i = 0; i < 15; i++) sum += Number(seq[i]) * WEIGHTS_15[i];
    return (10 - (sum % 10)) % 10 === checkDigit;
  }

  return false;
}

export function looksLikeNigerianPhoneAccount(accountNumber) {
  return /^(70|80|81|90|91)\d{8}$/.test(String(accountNumber || "").replace(/\D/g, ""));
}

/**
 * Predicts & ranks the most likely Nigerian banks for a 10-digit account number
 * using Proxim's popularity ranking + official CBN NUBAN check-digit validation.
 */
export function predictCandidateBanks(accountNumber, limit = 8) {
  const acct = String(accountNumber || "").replace(/\D/g, "");
  if (!/^\d{10}$/.test(acct)) return [];

  const matches = [];
  const isPhoneAcct = looksLikeNigerianPhoneAccount(acct);

  NIGERIAN_BANK_CATALOG.forEach((bank, idx) => {
    let matched = false;
    let boost = 0;

    if (isPhoneAcct && (bank.nipCode === "100004" || bank.nipCode === "100033")) {
      matched = true;
      boost = -30;
    } else if (bank.cbnCodes.some((c) => isValidNubanForCode(acct, c))) {
      matched = true;
    } else if (isValidNubanForCode(acct, bank.nipCode)) {
      matched = true;
    }

    if (matched) {
      matches.push({
        name: bank.name,
        code: bank.cbnCodes[0],
        nipCode: bank.nipCode,
        rank: idx + boost,
      });
    }
  });

  matches.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  return matches.slice(0, limit).map(({ name, code, nipCode }) => ({ name, code, nipCode }));
}
