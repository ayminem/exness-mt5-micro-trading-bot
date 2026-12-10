//+------------------------------------------------------------------+
//|                                              ExnessBotBridge.mq5 |
//|                    ZeroCost Quant <-> Exness MetaTrader 5 Bridge |
//|  Streams live Exness Demo/Real quotes, candles & account state   |
//|  to http://127.0.0.1:4000 and executes queued orders via CTrade. |
//+------------------------------------------------------------------+
#property copyright "ZeroCost Quant"
#property version   "1.00"
#property strict

#include <Trade\Trade.mqh>

input string BridgeUrl         = "http://127.0.0.1:4000";
input string SymbolsCsv        = "XAUUSD";   // Gold ONLY
input string SymbolSuffix      = "m";        // Exness Standard/Raw often uses "m" (XAUUSDm) or ""
input ENUM_TIMEFRAMES CandleTF = PERIOD_M1;  // 1-minute Gold candles for rapid scalping
input int    CandleCount       = 150;        // Number of historical bars to stream
input int    PollMilliseconds  = 250;        // Ultra-fast 250ms polling (4x/sec) for second-level scalps
input bool   AllowLiveAccount  = false;      // Safety lock: false = Demo accounts ONLY
input ulong  MagicNumber       = 20261126;

CTrade trade;
string g_symbols[];
datetime g_lastCandleSync = 0;

string EscapeJson(string s)
{
   StringReplace(s, "\\", "\\\\");
   StringReplace(s, "\"", "\\\"");
   return s;
}

string ResolveExnessSymbol(string baseSym)
{
   string candidates[4];
   candidates[0] = baseSym + SymbolSuffix;
   candidates[1] = baseSym;
   candidates[2] = baseSym + "m";
   candidates[3] = baseSym + "c";

   for(int i = 0; i < 4; i++)
   {
      if(candidates[i] == "") continue;
      if(SymbolSelect(candidates[i], true))
         return candidates[i];
   }
   return "";
}

string NormalizeToBotSymbol(string mt5Sym)
{
   string s = mt5Sym;
   StringToUpper(s);
   if(StringLen(s) > 1)
   {
      string last = StringSubstr(s, StringLen(s) - 1, 1);
      if(last == "M" || last == "C")
         s = StringSubstr(s, 0, StringLen(s) - 1);
   }
   // Map BTCUSD -> BTCUSDT for bot compatibility (keep XAUUSD / EURUSD as-is)
   if(s == "BTCUSD" || s == "ETHUSD" || s == "SOLUSD" || s == "XRPUSD" ||
      s == "DOGEUSD" || s == "ADAUSD" || s == "AVAXUSD" || s == "LINKUSD" || s == "DOTUSD" || s == "BNBUSD")
      return s + "T";
   return s;
}

string TfToString(ENUM_TIMEFRAMES tf)
{
   switch(tf)
   {
      case PERIOD_M1:  return "1m";
      case PERIOD_M5:  return "5m";
      case PERIOD_M15: return "15m";
      case PERIOD_M30: return "30m";
      case PERIOD_H1:  return "1h";
      case PERIOD_H4:  return "4h";
      case PERIOD_D1:  return "1d";
      default:         return "15m";
   }
}

string ExtractJsonString(string json, string key)
{
   string pattern = "\"" + key + "\":\"";
   int pos = StringFind(json, pattern);
   if(pos < 0) return "";
   pos += StringLen(pattern);
   int end = StringFind(json, "\"", pos);
   if(end < 0) return "";
   return StringSubstr(json, pos, end - pos);
}

double ExtractJsonNumber(string json, string key)
{
   string pattern = "\"" + key + "\":";
   int pos = StringFind(json, pattern);
   if(pos < 0) return 0.0;
   pos += StringLen(pattern);
   int end = pos;
   while(end < StringLen(json))
   {
      ushort ch = StringGetCharacter(json, end);
      if((ch >= '0' && ch <= '9') || ch == '.' || ch == '-' || ch == 'e' || ch == 'E' || ch == '+')
         end++;
      else
         break;
   }
   return StringToDouble(StringSubstr(json, pos, end - pos));
}

bool PostJson(string path, string body, string &responseOut)
{
   string url = BridgeUrl + path;
   string headers = "Content-Type: application/json\r\n";
   uchar postData[];
   uchar result[];
   string resultHeaders;

   StringToCharArray(body, postData, 0, StringLen(body), CP_UTF8);
   ResetLastError();
   int status = WebRequest("POST", url, headers, 3000, postData, result, resultHeaders);
   if(status == -1)
   {
      int err = GetLastError();
      PrintFormat("[ExnessBotBridge] WebRequest failed (%d). Add %s to Tools -> Options -> Expert Advisors -> Allow WebRequest.", err, BridgeUrl);
      return false;
   }
   responseOut = CharArrayToString(result, 0, ArraySize(result), CP_UTF8);
   return (status >= 200 && status < 300);
}

double CalcLotSize(string mt5Sym, double quoteUsdt, double requestedLots)
{
   double minLot  = SymbolInfoDouble(mt5Sym, SYMBOL_VOLUME_MIN);
   double maxLot  = SymbolInfoDouble(mt5Sym, SYMBOL_VOLUME_MAX);
   double lotStep = SymbolInfoDouble(mt5Sym, SYMBOL_VOLUME_STEP);
   if(minLot <= 0) minLot = 0.01;
   if(lotStep <= 0) lotStep = 0.01;

   double lots = requestedLots;
   if(lots <= 0 && quoteUsdt > 0)
   {
      double ask = SymbolInfoDouble(mt5Sym, SYMBOL_ASK);
      double contractSize = SymbolInfoDouble(mt5Sym, SYMBOL_TRADE_CONTRACT_SIZE);
      if(ask > 0 && contractSize > 0)
         lots = quoteUsdt / (ask * contractSize);
   }
   if(lots < minLot) lots = minLot;
   if(maxLot > 0 && lots > maxLot) lots = maxLot;
   lots = MathFloor(lots / lotStep) * lotStep;
   if(lots < minLot) lots = minLot;
   return NormalizeDouble(lots, 4);
}

void ExecuteQueuedCommand(string cmdJson)
{
   string orderId = ExtractJsonString(cmdJson, "orderId");
   string botSym  = ExtractJsonString(cmdJson, "symbol");
   string side    = ExtractJsonString(cmdJson, "side");
   double quoteQty = ExtractJsonNumber(cmdJson, "quoteQty");
   double reqLots  = ExtractJsonNumber(cmdJson, "lots");
   string reason   = ExtractJsonString(cmdJson, "reason");

   if(orderId == "" || botSym == "" || side == "") return;

   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   if(!isDemo && !AllowLiveAccount)
   {
      string errPayload = StringFormat("{\"orderId\":\"%s\",\"ok\":false,\"error\":\"Live account blocked (set AllowLiveAccount=true)\"}", EscapeJson(orderId));
      string resp;
      PostJson("/api/exness/fill", errPayload, resp);
      return;
   }

   // Match bot symbol (e.g. BTCUSDT) to Exness symbol (e.g. BTCUSDm)
   string base = botSym;
   if(StringSubstr(base, StringLen(base) - 4, 4) == "USDT")
      base = StringSubstr(base, 0, StringLen(base) - 1); // BTCUSDT -> BTCUSD
   string mt5Sym = ResolveExnessSymbol(base);
   if(mt5Sym == "")
   {
      string errPayload = StringFormat("{\"orderId\":\"%s\",\"ok\":false,\"error\":\"Symbol %s not found in Exness Market Watch\"}", EscapeJson(orderId), EscapeJson(botSym));
      string resp;
      PostJson("/api/exness/fill", errPayload, resp);
      return;
   }

   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetDeviationInPoints(30);

   bool ok = false;
   double execPrice = 0;
   double filledLots = 0;
   ulong ticket = 0;
   string errMsg = "";

   if(side == "BUY")
   {
      double lots = CalcLotSize(mt5Sym, quoteQty, reqLots);
      ok = trade.Buy(lots, mt5Sym, 0.0, 0.0, 0.0, reason);
      execPrice = trade.ResultPrice();
      filledLots = trade.ResultVolume();
      ticket = trade.ResultOrder();
      if(!ok) errMsg = trade.ResultRetcodeDescription();
   }
   else if(side == "SELL")
   {
      // Close existing BUY position(s) for this symbol if any, otherwise open SELL
      int closed = 0;
      for(int i = PositionsTotal() - 1; i >= 0; i--)
      {
         ulong posTicket = PositionGetTicket(i);
         if(posTicket > 0 && PositionGetString(POSITION_SYMBOL) == mt5Sym &&
            PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY)
         {
            double posVol = PositionGetDouble(POSITION_VOLUME);
            if(trade.PositionClose(posTicket))
            {
               ok = true;
               execPrice = trade.ResultPrice();
               filledLots += posVol;
               ticket = trade.ResultOrder();
               closed++;
            }
            else
            {
               errMsg = trade.ResultRetcodeDescription();
            }
         }
      }
      if(closed == 0 && !ok)
      {
         double lots = CalcLotSize(mt5Sym, quoteQty, reqLots);
         ok = trade.Sell(lots, mt5Sym, 0.0, 0.0, 0.0, reason);
         execPrice = trade.ResultPrice();
         filledLots = trade.ResultVolume();
         ticket = trade.ResultOrder();
         if(!ok) errMsg = trade.ResultRetcodeDescription();
      }
   }

   if(execPrice <= 0)
      execPrice = (side == "BUY") ? SymbolInfoDouble(mt5Sym, SYMBOL_ASK) : SymbolInfoDouble(mt5Sym, SYMBOL_BID);

   string fillJson = StringFormat(
      "{\"orderId\":\"%s\",\"ok\":%s,\"ticket\":\"%I64u\",\"mt5Symbol\":\"%s\",\"execPrice\":%.8f,\"lots\":%.4f,\"error\":\"%s\"}",
      EscapeJson(orderId),
      ok ? "true" : "false",
      ticket,
      EscapeJson(mt5Sym),
      execPrice,
      filledLots,
      EscapeJson(errMsg)
   );
   string resp;
   PostJson("/api/exness/fill", fillJson, resp);
}

int OnInit()
{
   string rawParts[];
   int n = StringSplit(SymbolsCsv, ',', rawParts);
   ArrayResize(g_symbols, 0);
   for(int i = 0; i < n; i++)
   {
      string sym = rawParts[i];
      StringTrimLeft(sym);
      StringTrimRight(sym);
      string resolved = ResolveExnessSymbol(sym);
      if(resolved != "")
      {
         int idx = ArraySize(g_symbols);
         ArrayResize(g_symbols, idx + 1);
         g_symbols[idx] = resolved;
         PrintFormat("[ExnessBotBridge] Tracking Exness symbol: %s -> %s", resolved, NormalizeToBotSymbol(resolved));
      }
   }
   EventSetMillisecondTimer(MathMax(150, PollMilliseconds));
   PrintFormat("[ExnessBotBridge] Gold (XAUUSD) 250ms Scalper Bridge initialized on %s (Demo=%s). Bridge URL: %s",
               AccountInfoString(ACCOUNT_SERVER),
               (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO) ? "true" : "false",
               BridgeUrl);
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason)
{
   EventKillTimer();
}

void OnTimer()
{
   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   bool includeCandles = (TimeCurrent() - g_lastCandleSync >= 15);
   if(includeCandles) g_lastCandleSync = TimeCurrent();

   string json = "{";
   json += StringFormat("\"account\":{\"login\":\"%I64d\",\"server\":\"%s\",\"currency\":\"%s\",\"balance\":%.2f,\"equity\":%.2f,\"freeMargin\":%.2f,\"profit\":%.2f,\"leverage\":%I64d,\"isDemo\":%s},",
      AccountInfoInteger(ACCOUNT_LOGIN),
      EscapeJson(AccountInfoString(ACCOUNT_SERVER)),
      EscapeJson(AccountInfoString(ACCOUNT_CURRENCY)),
      AccountInfoDouble(ACCOUNT_BALANCE),
      AccountInfoDouble(ACCOUNT_EQUITY),
      AccountInfoDouble(ACCOUNT_MARGIN_FREE),
      AccountInfoDouble(ACCOUNT_PROFIT),
      AccountInfoInteger(ACCOUNT_LEVERAGE),
      isDemo ? "true" : "false"
   );

   // Quotes
   json += "\"tickers\":{";
   for(int i = 0; i < ArraySize(g_symbols); i++)
   {
      string mt5Sym = g_symbols[i];
      string botSym = NormalizeToBotSymbol(mt5Sym);
      double bid = SymbolInfoDouble(mt5Sym, SYMBOL_BID);
      double ask = SymbolInfoDouble(mt5Sym, SYMBOL_ASK);
      double last = (bid + ask) * 0.5;
      if(i > 0) json += ",";
      json += StringFormat("\"%s\":{\"symbol\":\"%s\",\"mt5Symbol\":\"%s\",\"bid\":%.8f,\"ask\":%.8f,\"price\":%.8f}",
         botSym, botSym, EscapeJson(mt5Sym), bid, ask, last);
   }
   json += "},";

   // Candles (every 15s)
   json += StringFormat("\"timeframe\":\"%s\",\"candles\":{", TfToString(CandleTF));
   if(includeCandles)
   {
      int writtenSyms = 0;
      for(int i = 0; i < ArraySize(g_symbols); i++)
      {
         string mt5Sym = g_symbols[i];
         string botSym = NormalizeToBotSymbol(mt5Sym);
         MqlRates rates[];
         ArraySetAsSeries(rates, false);
         int copied = CopyRates(mt5Sym, CandleTF, 0, CandleCount, rates);
         if(copied <= 0) continue;
         if(writtenSyms > 0) json += ",";
         json += "\"" + botSym + "\":[";
         for(int c = 0; c < copied; c++)
         {
            if(c > 0) json += ",";
            json += StringFormat("[%I64d,%.6f,%.6f,%.6f,%.6f,%I64d]",
               (long)rates[c].time * 1000,
               rates[c].open, rates[c].high, rates[c].low, rates[c].close,
               (long)rates[c].tick_volume);
         }
         json += "]";
         writtenSyms++;
      }
   }
   json += "},";

   // Open Positions
   json += "\"positions\":[";
   int pCount = 0;
   for(int i = 0; i < PositionsTotal(); i++)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(pCount > 0) json += ",";
      string mt5Sym = PositionGetString(POSITION_SYMBOL);
      json += StringFormat("{\"ticket\":\"%I64u\",\"symbol\":\"%s\",\"mt5Symbol\":\"%s\",\"side\":\"%s\",\"lots\":%.4f,\"openPrice\":%.6f,\"currentPrice\":%.6f,\"profit\":%.2f}",
         ticket,
         NormalizeToBotSymbol(mt5Sym),
         EscapeJson(mt5Sym),
         (PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY) ? "BUY" : "SELL",
         PositionGetDouble(POSITION_VOLUME),
         PositionGetDouble(POSITION_PRICE_OPEN),
         PositionGetDouble(POSITION_PRICE_CURRENT),
         PositionGetDouble(POSITION_PROFIT));
      pCount++;
   }
   json += "]}";

   string resp = "";
   if(PostJson("/api/exness/heartbeat", json, resp))
   {
      // Check if server returned a queued command
      if(StringFind(resp, "\"orderId\":\"") >= 0)
      {
         ExecuteQueuedCommand(resp);
      }
   }
}
//+------------------------------------------------------------------+
