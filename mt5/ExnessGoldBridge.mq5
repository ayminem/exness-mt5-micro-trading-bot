//+------------------------------------------------------------------+
//|                                             ExnessGoldBridge.mq5 |
//|         100% Exness MetaTrader 5 <-> Multi-Asset Scalper Bridge  |
//|  Uses MT5 FILE_COMMON IPC (zero WebRequest whitelist needed!).   |
//|  Streams ALL Exness Market Watch symbols (Gold, Forex, Crypto,   |
//|  Indices, Oil, Stocks) and executes BUY / SELL / CLOSE on any!   |
//+------------------------------------------------------------------+
#property copyright "ZeroCost Exness Scalper"
#property version   "3.00"
#property strict

#include <Trade\Trade.mqh>

input string BridgeFolder     = "exness_gold"; // Folder inside MetaQuotes\Terminal\Common\Files\
input string ExtraSymbolsCsv  = "XAUUSDm,BTCUSDm,ETHUSDm,EURUSDm,GBPUSDm,USDJPYm,USTECm,US30m,USOILm,XAGUSDm";
input ENUM_TIMEFRAMES ChartTF = PERIOD_M1;     // Candle timeframe streamed to engine
input int    CandleCount      = 120;           // Number of M1 candles to stream per active symbol
input double DefaultLots      = 0.01;          // Minimum lot size
input int    TimerMs          = 200;           // 200ms timer (5x/sec) + instant OnTick()
input bool   AllowLiveAccount = false;         // Safety lock: false = Exness DEMO accounts ONLY
input ulong  MagicNumber      = 20261126;

CTrade trade;
string g_symbols[];
string g_stateFile = "";
string g_stateTmp  = "";
string g_cmdFile   = "";
string g_fillFile  = "";
string g_fillTmp   = "";
datetime g_lastCandleSync = 0;
ulong    g_lastStateWriteMs = 0;
int      g_ordersExecuted = 0;
string   g_lastActionMsg = "Waiting for signal...";

string EscapeJson(string s)
{
   StringReplace(s, "\\", "\\\\");
   StringReplace(s, "\"", "\\\"");
   return s;
}

bool HasSymbolInList(string sym)
{
   for(int i = 0; i < ArraySize(g_symbols); i++)
      if(g_symbols[i] == sym) return true;
   return false;
}

void AddSymbolIfValid(string sym)
{
   StringTrimLeft(sym);
   StringTrimRight(sym);
   if(sym == "" || HasSymbolInList(sym)) return;
   if(SymbolSelect(sym, true))
   {
      int idx = ArraySize(g_symbols);
      ArrayResize(g_symbols, idx + 1);
      g_symbols[idx] = sym;
   }
}

string ResolveAnyExnessSymbol(string requested)
{
   StringTrimLeft(requested);
   StringTrimRight(requested);
   if(requested == "") return _Symbol;
   if(SymbolSelect(requested, true)) return requested;

   string candidates[5];
   candidates[0] = requested + "m";
   candidates[1] = requested + "c";
   candidates[2] = requested + "z";
   candidates[3] = requested + "r";
   string stripped = requested;
   if(StringLen(stripped) > 4 && StringSubstr(stripped, StringLen(stripped) - 4, 4) == "USDT")
      stripped = StringSubstr(stripped, 0, StringLen(stripped) - 1); // BTCUSDT -> BTCUSD
   candidates[4] = stripped + "m";

   for(int i = 0; i < 5; i++)
   {
      if(SymbolSelect(candidates[i], true))
         return candidates[i];
   }
   if(SymbolSelect(stripped, true)) return stripped;
   return "";
}

void BuildTrackedSymbols()
{
   ArrayResize(g_symbols, 0);
   AddSymbolIfValid(_Symbol);

   // Add configured popular Exness symbols (Gold, Crypto, Forex, Indices, Oil)
   string parts[];
   int n = StringSplit(ExtraSymbolsCsv, ',', parts);
   for(int i = 0; i < n; i++)
   {
      string resolved = ResolveAnyExnessSymbol(parts[i]);
      if(resolved != "") AddSymbolIfValid(resolved);
   }

   // Also include all symbols currently visible in the user's Market Watch (up to 40)
   int mwTotal = SymbolsTotal(true);
   for(int i = 0; i < mwTotal && ArraySize(g_symbols) < 40; i++)
   {
      string s = SymbolName(i, true);
      AddSymbolIfValid(s);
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

bool WriteCommonFileAtomic(string tmpPath, string finalPath, string content)
{
   int h = FileOpen(tmpPath, FILE_WRITE | FILE_BIN | FILE_COMMON);
   if(h == INVALID_HANDLE) return false;
   uchar bytes[];
   int len = StringToCharArray(content, bytes, 0, StringLen(content), CP_UTF8);
   if(len > 0) FileWriteArray(h, bytes, 0, len);
   FileClose(h);
   FileMove(tmpPath, FILE_COMMON, finalPath, FILE_COMMON | FILE_REWRITE);
   return true;
}

string ReadAndDeleteCommandFile()
{
   if(!FileIsExist(g_cmdFile, FILE_COMMON)) return "";
   int h = FileOpen(g_cmdFile, FILE_READ | FILE_BIN | FILE_COMMON);
   if(h == INVALID_HANDLE) return "";
   int sz = (int)FileSize(h);
   string text = "";
   if(sz > 0)
   {
      uchar buf[];
      ArrayResize(buf, sz);
      FileReadArray(h, buf, 0, sz);
      text = CharArrayToString(buf, 0, sz, CP_UTF8);
   }
   FileClose(h);
   FileDelete(g_cmdFile, FILE_COMMON);
   return text;
}

double NormalizeLots(string sym, double reqLots)
{
   double minLot  = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
   double maxLot  = SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX);
   double lotStep = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
   if(minLot <= 0) minLot = 0.01;
   if(lotStep <= 0) lotStep = 0.01;

   double lots = (reqLots > 0) ? reqLots : DefaultLots;
   if(lots < minLot) lots = minLot;
   if(maxLot > 0 && lots > maxLot) lots = maxLot;
   lots = MathFloor(lots / lotStep) * lotStep;
   if(lots < minLot) lots = minLot;
   return NormalizeDouble(lots, 2);
}

void WriteStateSnapshot(bool forceCandles = false)
{
   ulong nowMs = GetTickCount64();
   if(!forceCandles && nowMs - g_lastStateWriteMs < 150) return;
   g_lastStateWriteMs = nowMs;

   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   bool includeCandles = forceCandles || (TimeCurrent() - g_lastCandleSync >= 6);
   if(includeCandles) g_lastCandleSync = TimeCurrent();

   string json = "{";
   json += StringFormat("\"ts\":%I64d,", (long)TimeCurrent() * 1000);
   json += StringFormat("\"tickMs\":%I64u,", nowMs);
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

   // Stream ALL tracked Exness symbols
   json += "\"tickers\":{";
   int tCount = 0;
   for(int i = 0; i < ArraySize(g_symbols); i++)
   {
      string sym = g_symbols[i];
      double bid = SymbolInfoDouble(sym, SYMBOL_BID);
      double ask = SymbolInfoDouble(sym, SYMBOL_ASK);
      if(bid <= 0 && ask <= 0) continue;
      double mid = (bid > 0 && ask > 0) ? (bid + ask) * 0.5 : MathMax(bid, ask);
      long spreadPts = SymbolInfoInteger(sym, SYMBOL_SPREAD);
      double point = SymbolInfoDouble(sym, SYMBOL_POINT);
      if(tCount > 0) json += ",";
      json += StringFormat("\"%s\":{\"symbol\":\"%s\",\"mt5Symbol\":\"%s\",\"bid\":%.6f,\"ask\":%.6f,\"price\":%.6f,\"spreadPoints\":%I64d,\"point\":%.6f}",
         EscapeJson(sym), EscapeJson(sym), EscapeJson(sym), bid, ask, mid, spreadPts, point);
      tCount++;
   }
   json += "},";

   // Open Positions across ALL symbols
   json += "\"positions\":[";
   int pCount = 0;
   for(int i = 0; i < PositionsTotal(); i++)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      string pSym = PositionGetString(POSITION_SYMBOL);
      if(pCount > 0) json += ",";
      json += StringFormat("{\"ticket\":\"%I64u\",\"symbol\":\"%s\",\"mt5Symbol\":\"%s\",\"side\":\"%s\",\"lots\":%.2f,\"openPrice\":%.6f,\"currentPrice\":%.6f,\"profit\":%.2f,\"openTimeMs\":%I64d}",
         ticket,
         EscapeJson(pSym),
         EscapeJson(pSym),
         (PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY) ? "BUY" : "SELL",
         PositionGetDouble(POSITION_VOLUME),
         PositionGetDouble(POSITION_PRICE_OPEN),
         PositionGetDouble(POSITION_PRICE_CURRENT),
         PositionGetDouble(POSITION_PROFIT),
         (long)PositionGetInteger(POSITION_TIME) * 1000);
      pCount++;
   }
   json += "]";

   // M1 Candles for top 12 symbols every 6s
   if(includeCandles)
   {
      json += ",\"candlesMap\":{";
      int cSyms = 0;
      int maxCandleSyms = MathMin(ArraySize(g_symbols), 12);
      for(int i = 0; i < maxCandleSyms; i++)
      {
         string sym = g_symbols[i];
         MqlRates rates[];
         ArraySetAsSeries(rates, false);
         int copied = CopyRates(sym, ChartTF, 0, CandleCount, rates);
         if(copied <= 0) continue;
         if(cSyms > 0) json += ",";
         json += "\"" + EscapeJson(sym) + "\":[";
         for(int c = 0; c < copied; c++)
         {
            if(c > 0) json += ",";
            json += StringFormat("[%I64d,%.6f,%.6f,%.6f,%.6f,%I64d]",
               (long)rates[c].time * 1000,
               rates[c].open, rates[c].high, rates[c].low, rates[c].close,
               (long)rates[c].tick_volume);
         }
         json += "]";
         cSyms++;
      }
      json += "}";
   }

   json += "}";
   WriteCommonFileAtomic(g_stateTmp, g_stateFile, json);

   double chartBid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double chartAsk = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   string modeTag = isDemo ? "EXNESS DEMO" : (AllowLiveAccount ? "EXNESS LIVE" : "LIVE LOCKED");
   Comment(StringFormat(
      "=== ZeroCost Exness Multi-Asset Bridge ===\n"
      "Status:   CONNECTED (%s) | Symbols: %d\n"
      "Chart:    %s | Bid: %.4f | Ask: %.4f\n"
      "Account:  %I64d (%s) | Lev: 1:%I64d\n"
      "Balance:  $%.2f | Equity: $%.2f | Floating: $%.2f\n"
      "Open Pos: %d | Executed: %d\n"
      "Last:     %s",
      modeTag, tCount, _Symbol, chartBid, chartAsk,
      AccountInfoInteger(ACCOUNT_LOGIN), AccountInfoString(ACCOUNT_SERVER), AccountInfoInteger(ACCOUNT_LEVERAGE),
      AccountInfoDouble(ACCOUNT_BALANCE), AccountInfoDouble(ACCOUNT_EQUITY), AccountInfoDouble(ACCOUNT_PROFIT),
      pCount, g_ordersExecuted, g_lastActionMsg
   ));
}

void ProcessIncomingCommand()
{
   string cmd = ReadAndDeleteCommandFile();
   if(cmd == "") return;

   string orderId = ExtractJsonString(cmd, "orderId");
   string reqSym  = ExtractJsonString(cmd, "symbol");
   string action  = ExtractJsonString(cmd, "side"); // BUY, SELL, or CLOSE
   double reqLots = ExtractJsonNumber(cmd, "lots");
   string reason  = ExtractJsonString(cmd, "reason");
   if(orderId == "" || action == "") return;

   bool isDemo = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
   if(!isDemo && !AllowLiveAccount)
   {
      string errJson = StringFormat("{\"orderId\":\"%s\",\"ok\":false,\"error\":\"Live account blocked (set AllowLiveAccount=true)\"}", EscapeJson(orderId));
      WriteCommonFileAtomic(g_fillTmp, g_fillFile, errJson);
      return;
   }

   string mt5Sym = ResolveAnyExnessSymbol(reqSym);
   if(mt5Sym == "")
   {
      string errJson = StringFormat("{\"orderId\":\"%s\",\"ok\":false,\"error\":\"Symbol %s not found in Exness MT5\"}", EscapeJson(orderId), EscapeJson(reqSym));
      WriteCommonFileAtomic(g_fillTmp, g_fillFile, errJson);
      return;
   }
   AddSymbolIfValid(mt5Sym);

   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetDeviationInPoints(50);

   bool ok = false;
   double execPrice = 0;
   double filledLots = 0;
   double closedProfit = 0;
   ulong ticket = 0;
   string errMsg = "";

   if(action == "CLOSE")
   {
      int closed = 0;
      for(int i = PositionsTotal() - 1; i >= 0; i--)
      {
         ulong posTicket = PositionGetTicket(i);
         if(posTicket > 0 && PositionGetString(POSITION_SYMBOL) == mt5Sym)
         {
            double vol = PositionGetDouble(POSITION_VOLUME);
            double prof = PositionGetDouble(POSITION_PROFIT);
            if(trade.PositionClose(posTicket))
            {
               ok = true;
               execPrice = trade.ResultPrice();
               filledLots += vol;
               closedProfit += prof;
               ticket = trade.ResultOrder();
               closed++;
            }
            else errMsg = trade.ResultRetcodeDescription();
         }
      }
      if(closed == 0 && !ok) errMsg = "No open position to close on " + mt5Sym;
   }
   else if(action == "BUY" || action == "OPEN_BUY")
   {
      double lots = NormalizeLots(mt5Sym, reqLots);
      ok = trade.Buy(lots, mt5Sym, 0.0, 0.0, 0.0, reason);
      execPrice = trade.ResultPrice();
      filledLots = trade.ResultVolume();
      ticket = trade.ResultOrder();
      if(!ok) errMsg = trade.ResultRetcodeDescription();
   }
   else if(action == "OPEN_SELL")
   {
      double lots = NormalizeLots(mt5Sym, reqLots);
      ok = trade.Sell(lots, mt5Sym, 0.0, 0.0, 0.0, reason);
      execPrice = trade.ResultPrice();
      filledLots = trade.ResultVolume();
      ticket = trade.ResultOrder();
      if(!ok) errMsg = trade.ResultRetcodeDescription();
   }
   else if(action == "SELL")
   {
      int closedBuys = 0;
      for(int i = PositionsTotal() - 1; i >= 0; i--)
      {
         ulong posTicket = PositionGetTicket(i);
         if(posTicket > 0 && PositionGetString(POSITION_SYMBOL) == mt5Sym &&
            PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY)
         {
            double vol = PositionGetDouble(POSITION_VOLUME);
            double prof = PositionGetDouble(POSITION_PROFIT);
            if(trade.PositionClose(posTicket))
            {
               ok = true;
               execPrice = trade.ResultPrice();
               filledLots += vol;
               closedProfit += prof;
               ticket = trade.ResultOrder();
               closedBuys++;
            }
            else errMsg = trade.ResultRetcodeDescription();
         }
      }
      if(closedBuys == 0 && !ok)
      {
         double lots = NormalizeLots(mt5Sym, reqLots);
         ok = trade.Sell(lots, mt5Sym, 0.0, 0.0, 0.0, reason);
         execPrice = trade.ResultPrice();
         filledLots = trade.ResultVolume();
         ticket = trade.ResultOrder();
         if(!ok) errMsg = trade.ResultRetcodeDescription();
      }
   }

   if(execPrice <= 0)
      execPrice = (action == "BUY") ? SymbolInfoDouble(mt5Sym, SYMBOL_ASK) : SymbolInfoDouble(mt5Sym, SYMBOL_BID);

   if(ok)
   {
      g_ordersExecuted++;
      g_lastActionMsg = StringFormat("%s %.2f %s @ %.4f", action, filledLots, mt5Sym, execPrice);
   }
   else
   {
      g_lastActionMsg = StringFormat("ERR %s %s: %s", action, mt5Sym, errMsg);
   }

   string fillJson = StringFormat(
      "{\"orderId\":\"%s\",\"ok\":%s,\"ticket\":\"%I64u\",\"mt5Symbol\":\"%s\",\"execPrice\":%.6f,\"lots\":%.2f,\"profit\":%.2f,\"error\":\"%s\"}",
      EscapeJson(orderId),
      ok ? "true" : "false",
      ticket,
      EscapeJson(mt5Sym),
      execPrice,
      filledLots,
      closedProfit,
      EscapeJson(errMsg)
   );
   WriteCommonFileAtomic(g_fillTmp, g_fillFile, fillJson);
   WriteStateSnapshot(false);
}

int OnInit()
{
   BuildTrackedSymbols();
   FolderCreate(BridgeFolder, FILE_COMMON);
   g_stateFile = BridgeFolder + "\\state.json";
   g_stateTmp  = BridgeFolder + "\\state.tmp";
   g_cmdFile   = BridgeFolder + "\\command.json";
   g_fillFile  = BridgeFolder + "\\fill.json";
   g_fillTmp   = BridgeFolder + "\\fill.tmp";

   EventSetMillisecondTimer(MathMax(100, TimerMs));
   WriteStateSnapshot(true);
   PrintFormat("[ExnessGoldBridge] Multi-Asset Bridge started (%d symbols, Server=%s, Login=%I64d)",
               ArraySize(g_symbols), AccountInfoString(ACCOUNT_SERVER), AccountInfoInteger(ACCOUNT_LOGIN));
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   Comment("");
}

void OnTick()
{
   ProcessIncomingCommand();
   WriteStateSnapshot(false);
}

void OnTimer()
{
   ProcessIncomingCommand();
   WriteStateSnapshot(false);
}
//+------------------------------------------------------------------+
