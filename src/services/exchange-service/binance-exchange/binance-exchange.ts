import { USDMClient, WebsocketClient } from "binance";
import { generateNewOrderId as binanceGenerateNewOrderId } from "binance/lib/util/requestUtils.js";

type BinanceNetworkKey = Parameters<typeof binanceGenerateNewOrderId>[0];
import type {
  Kline,
  KlineInterval,
  SymbolLotSizeFilter,
  SymbolMarketLotSizeFilter,
  SymbolPriceFilter,
} from "binance/lib/types/shared";
import type {
  FuturesSymbolExchangeInfo,
  FuturesSymbolMinNotionalFilter,
  NewFuturesOrderParams,
  FuturesPositionTrade,
} from "binance/lib/types/futures";
import { calc_UnrealizedPnl } from "@/utils/maths.util";
import type {
  IBalanceInfo,
  ICancelOrderResponse,
  ICandleInfo,
  IFeeRate,
  IForceOrder,
  IGetPositionHistoryParams,
  IOrder,
  IPlaceOrderParams,
  IPlaceOrderResponse,
  IPosition,
  ISymbolInfo,
  ITrade,
  IWSTradeTick,
  IWSOrderUpdate,
  IWSPositionUpdate,
  TCandleResolution,
  TOrderSide,
  TOrderStatus,
  TOrderType,
  TPositionSide,
  TPositionType,
} from "../exchange-type";
import { generateRandomString } from "@/utils/strings.util";
import type { IExchangeInstance } from "../exchange-service";

type TPriceListener = (price: number) => void;
type TPriceTimestampListener = (price: number, timestamp: number) => void;
type TTradeListener = (trade: IWSTradeTick) => void;
type TAggTradeAckWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type TPositionMeta = {
  symbol: string;
  side: TPositionSide;
  leverage: number;
  marginMode: TPositionType;
  liquidationPrice: number;
  maintenanceMargin: number;
  initialMargin: number;
  notional: number;
  size: number;
  avgPrice: number;
  createTime: number;
};

class BinanceExchange implements IExchangeInstance {
  private static readonly AGG_TRADE_WATCHDOG_TIMEOUT_MS = 10_000;
  private static readonly AGG_TRADE_WATCHDOG_INTERVAL_MS = 1_000;
  private static readonly AGG_TRADE_SUBSCRIBE_ACK_TIMEOUT_MS = 5_000;
  private static readonly AGG_TRADE_SUBSCRIBE_MAX_ATTEMPTS = 3;
  private static readonly AGG_TRADE_SUBSCRIBE_RETRY_DELAY_MS = 1_000;
  // markPrice@1s should tick every second on the same usdmMarket socket. If neither
  // markPrice nor aggTrade arrives for this long, the socket itself is considered dead.
  private static readonly MARKET_WS_HEALTH_TIMEOUT_MS = 15_000;
  private static readonly AGG_TRADE_RECONNECT_COOLDOWN_MS = 60_000;
  private static readonly AGG_TRADE_WS_KEY = "usdmMarket";

  private _client: USDMClient;
  private _wsClient: WebsocketClient;
  private _symbols: string[];
  private _isTestnet: boolean;

  private _prices: Record<string, number> = {};
  private _ltpPrices: Record<string, number> = {};
  private _subscribedSymbols: Record<string, boolean> = {};
  private _subscribedAggTradeSymbols: Record<string, boolean> = {};
  private _lastAggTradeAt: Record<string, number> = {};
  private _lastMarketWsEventAt = 0;
  private _lastAggTradeReconnectAt = 0;
  private _aggTradeSubscriptionPromises: Record<string, Promise<void> | undefined> = {};
  private _aggTradeAckWaiters: Map<string, TAggTradeAckWaiter> = new Map();
  private _aggTradeWatchdogTimer?: NodeJS.Timeout;
  private _aggTradeWatchdogRunning = false;
  private _aggTradeReconnectInProgress = false;
  private _normalizedToOriginalSymbol: Record<string, string> = {};

  private _priceListenerCallbacks: Record<string, Record<string, TPriceListener>> = {};
  private _priceTimestampListenerCallbacks: Record<string, Record<string, TPriceTimestampListener>> = {};
  private _tradeListenerCallbacks: Record<string, Record<string, TTradeListener>> = {};
  private _orderListenerCallbacks: Record<string, (order: IWSOrderUpdate) => void> = {};
  private _positionUpdateCallbacks: Record<string, (update: IWSPositionUpdate) => void> = {};

  private _symbolSideToPositionId: Map<string, number> = new Map();
  private _positionMetaById: Map<number, TPositionMeta> = new Map();
  private _closedPositionMetaById: Map<number, TPositionMeta> = new Map();
  private _recentClosedPositions: Map<number, IPosition> = new Map();
  private _symbolInfoCache: Map<string, FuturesSymbolExchangeInfo> = new Map();
  private _exchangeInfoPromise?: Promise<void>;

  constructor(apiKey: string, secretKey: string, symbols: string[]) {
    this._symbols = symbols;
    this._isTestnet = process.env.IS_TESTNET === "true";

    this._client = new USDMClient({
      api_key: this._isTestnet ? process.env.TESTNET_API_KEY : apiKey,
      api_secret: this._isTestnet ? process.env.TESTNET_API_SECRET : secretKey,
      testnet: this._isTestnet,
    });

    this._wsClient = new WebsocketClient({
      api_key: this._isTestnet ? process.env.TESTNET_API_KEY : apiKey,
      api_secret: this._isTestnet ? process.env.TESTNET_API_SECRET : secretKey,
      testnet: this._isTestnet,
      beautify: true,
    });

    if (this._isTestnet) {
      console.log("[BinanceExchange] Using Binance Futures TESTNET (IS_TESTNET=true)");
    }

    this._mapWsEvents();
  }

  async generateClientOrderId(): Promise<string> {
    const networkKey = this._getClientNetworkKey();
    const fallback = () => `x-15PC4ZJy${generateRandomString(16)}`;

    try {
      const generated = binanceGenerateNewOrderId(networkKey);
      if (typeof generated === "string" && generated.length > 0) {
        return generated;
      }
      console.warn(`[BinanceExchange] Helper returned invalid client order id, falling back. Value: ${generated}`);
    } catch (error) {
      console.error(`[BinanceExchange] Failed to fetch client order id via helper (network=${networkKey}):`, error);
    }

    const fallbackId = fallback();
    console.warn(`[BinanceExchange] Falling back to locally generated client order id (${fallbackId})`);
    return fallbackId;
  }

  async prepare(): Promise<void> {
    const wsMarket = this._isTestnet ? "usdmTestnet" : "usdm";
    await Promise.all([
      ...this._symbols.map((symbol) => this._subscribeMarkPrice(symbol)),
      ...this._symbols.map((symbol) => this._subscribeAggTrades(symbol)),
      this._wsClient.subscribeUsdFuturesUserDataStream(wsMarket),
    ]);
  }

  async getBalances(): Promise<IBalanceInfo[]> {
    const balances = await this._client.getBalanceV3();

    return balances.map((balance) => ({
      coin: balance.asset,
      free: Number(balance.availableBalance),
      frozen: Number(balance.balance) - Number(balance.availableBalance),
    }));
  }

  async getCandles(symbol: string, startDate: Date, endDate: Date, resolution: TCandleResolution): Promise<ICandleInfo[]> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    const interval = this._mapResolution(resolution);
    const intervalMs = this._resolutionToMs(resolution);
    if (!intervalMs) {
      throw new Error(`Unsupported resolution ${resolution} for Binance candle pagination`);
    }

    const startTime = startDate.getTime();
    const endTime = endDate.getTime();
    const limit = 1500;
    let fetchStart = startTime;
    const candles: ICandleInfo[] = [];

    while (fetchStart < endTime) {
      let klines: Kline[] = [];
      /**
       * Sometimes this is happened
       * ++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++
       *  [BINANCE] serverTime:  2026-02-13T12:58:00.134Z
       *  [BINANCE] candles fetchStart:  2026-02-13T12:55:00.000Z
       *  [BINANCE] candles endTime:  2026-02-13T12:58:00.002Z
       *  [BINANCE] fetched candles:  2
       *  [BINANCE] fetched candles[0].openTime:  2026-02-13T12:55:00.000Z
       *  [BINANCE] fetched candles[last].openTime:  2026-02-13T12:56:00.000Z // 12:57 not returned by binance
       * ++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++
       */
      const maxAttempts = 10;
      for (let i = 0; i < maxAttempts; i++) {
        if (i >= maxAttempts - 10) {
          fetchStart = fetchStart - (100 * 60 * 1000);
        }
        klines = (await this._client.getKlines({
          symbol: normalizedSymbol,
          interval,
          startTime: fetchStart,
          endTime,
          limit,
        })) as Kline[];

        let lastChunk: ICandleInfo | undefined;
        if (!!klines.length) {
          const mappedChunk = klines.map(([openTime, openPrice, highPrice, lowPrice, closePrice, volume, closeTime]) => ({
            timestamp: openTime,
            openTime: openTime,
            closeTime: closeTime,
            openPrice: Number(openPrice),
            highPrice: Number(highPrice),
            lowPrice: Number(lowPrice),
            closePrice: Number(closePrice),
            volume: Number(volume),
          }));

          let chunkStartIdx = 0;
          if (candles.length > 0) {
            const lastTs = candles[candles.length - 1].timestamp;
            while (chunkStartIdx < mappedChunk.length && mappedChunk[chunkStartIdx].timestamp <= lastTs) {
              chunkStartIdx++;
            }
          }

          if (chunkStartIdx < mappedChunk.length) {
            const existingOpenTimes = new Set(candles.map((c) => c.openTime));
            const newCandles = mappedChunk
              .slice(chunkStartIdx)
              .filter((c) => !existingOpenTimes.has(c.openTime));
            candles.push(...newCandles);
          }

          lastChunk = mappedChunk[mappedChunk.length - 1];
          fetchStart = lastChunk.timestamp + intervalMs;
        }

        // If last mapped chunk reaches the minute boundary (0s 0ms) of endTime, break the loop
        const endTimeMinuteBoundary = Math.floor(endTime / intervalMs) * intervalMs;
        if (!!lastChunk && lastChunk.timestamp + intervalMs >= endTimeMinuteBoundary) break;
        // console.log("Server time: ", toIso(serverTime));
        // console.log("Start time: ", toIso(fetchStart));
        // console.log("End time: ", toIso(endTime));
        // console.log(`[BINANCE] (${i}/${maxAttempts}) Waiting for 1 second because last chunk is not the exact minute ${lastChunk ? toIso(lastChunk?.timestamp) : null} or 1 minute before endTime: ${toIso(endTime)}...`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      if (klines.length < limit) break;
    }

    return candles;
  }

  async setLeverage(symbol: string, leverage: number): Promise<boolean> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    await this._client.setLeverage({ symbol: normalizedSymbol, leverage });
    return true;
  }

  async setMarginMode(symbol: string, marginMode: TPositionType): Promise<boolean> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    const apiMarginType = marginMode === "isolated" ? "ISOLATED" : "CROSSED";

    try {
      await this._client.setMarginType({
        symbol: normalizedSymbol,
        marginType: apiMarginType,
      });
      return true;
    } catch (error) {
      const errorCode = (error as any)?.code ?? (error as any)?.body?.code;
      const errorMessage = `${(error as any)?.message ?? ""}`.toLowerCase();
      const isNoOpMarginError =
        errorCode === -4046 || errorMessage.includes("no need to change margin type");

      if (isNoOpMarginError) {
        // Binance responds with -4046 when the margin type already matches the requested mode.
        console.info(
          `[BinanceExchange] Margin mode already ${apiMarginType} for ${symbol}, continuing without changes.`,
        );
        return true;
      }

      console.error(`[BinanceExchange] Failed to set margin mode (symbol=${symbol}, mode=${apiMarginType})`, error);
      return false;
    }
  }

  async getPosition(symbol: string): Promise<IPosition | undefined> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    const positions = await this._client.getPositionsV3({ symbol: normalizedSymbol });
    const position = positions.find((pos) => Math.abs(Number(pos.positionAmt)) > 0);

    if (!position) return undefined;

    return this._mapBinancePosition(position, symbol);
  }

  async getOpenedPositions(): Promise<IPosition[]> {
    const positions = await this._client.getPositionsV3();

    const mapped = positions
      .filter((pos) => Math.abs(Number(pos.positionAmt)) > 0)
      .map((pos) => {
        const originalSymbol = this._toOriginalSymbol(pos.symbol);
        return this._mapBinancePosition(pos, originalSymbol);
      })
      .filter((pos): pos is IPosition => !!pos);

    return mapped;
  }

  async getForceOrders(symbol: string): Promise<IForceOrder[]> {
    const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;

    const raw = await this._client.getForceOrders({
      symbol,
      startTime: threeDaysAgo,
      autoCloseType: "LIQUIDATION",
    });
    return raw.map((o) => ({
      orderId: o.orderId,
      symbol: o.symbol,
      status: this._mapOrderStatus(o.status),
      clientOrderId: o.clientOrderId,
      side: (o.side?.toLowerCase() || "buy") as TOrderSide,
      avgPrice: Number(o.avgPrice ?? 0),
      executedQty: Number(o.executedQty ?? 0),
      cumQuote: Number(o.cumQuote ?? 0),
      time: o.time,
      updateTime: o.updateTime,
    }));
  }

  async getPositionsHistory(params: IGetPositionHistoryParams): Promise<IPosition[]> {
    const { positionId, symbol } = params;

    if (positionId) {
      const cached = this._recentClosedPositions.get(positionId);
      if (cached) {
        return [cached];
      }
      const reconstructed = await this._buildClosedPositionFromRest(positionId);
      return reconstructed ? [reconstructed] : [];
    }

    const reconstructedFromIncomeAndForceOrders = !!symbol ? await this._reconstructPositionHistoryFromIncomeAndForceOrders(symbol) : [];
    const cached = Array.from(this._recentClosedPositions.values());

    const DEDUPE_MS = 60_000;
    const merged = [...cached];
    for (const pos of reconstructedFromIncomeAndForceOrders) {
      const isDuplicate = merged.some(
        (c) =>
          c.symbol === pos.symbol &&
          c.side === pos.side &&
          c.size === pos.size &&
          Math.abs(c.updateTime - pos.updateTime) <= DEDUPE_MS
      );
      if (!isDuplicate) merged.push(pos);
    }
    return merged.sort((a, b) => b.updateTime - a.updateTime);
  }

  async getMarkPrice(symbol: string): Promise<number> {
    if (this._isTestnet) {
      const prices = await this._client.getMarkPrice();
      return Number(prices.find((p) => p.symbol === symbol)?.markPrice);
    }

    await this._subscribeMarkPrice(symbol);

    while (typeof this._prices[symbol] !== "number") {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return this._prices[symbol];
  }

  /** Returns last traded price (LTP) for the symbol. */
  async getLTPPrice(symbol: string): Promise<number> {
    if (this._isTestnet) {
      const prices = await this._client.getMarkPrice();
      return Number(prices.find((p) => p.symbol === symbol)?.markPrice);
    }

    await this._subscribeAggTrades(symbol);

    while (typeof this._ltpPrices[symbol] !== "number") {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return this._ltpPrices[symbol];
  }

  /**
   * Derives price precision (decimal places) from PRICE_FILTER.tickSize.
   * e.g. tickSize "0.000010" → 5 (the significant digit 1 is at the 5th decimal place).
   */
  private parsePricePrecisionFromFilters(filters: FuturesSymbolExchangeInfo["filters"]): number {
    const priceFilter = filters.find((f): f is SymbolPriceFilter => f.filterType === "PRICE_FILTER");
    const tickSizeStr = priceFilter?.tickSize;
    if (typeof tickSizeStr !== "string" || !tickSizeStr) {
      throw new Error("Missing PRICE_FILTER.tickSize in Binance Futures exchangeInfo");
    }
    const afterDecimal = tickSizeStr.split(".")[1] ?? "";
    const trimmed = afterDecimal.replace(/0+$/, "");
    return trimmed.length;
  }

  async getSymbolInfo(symbol: string): Promise<ISymbolInfo> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    const info = await this._getSymbolExchangeInfo(symbol);
    const leverageBrackets = await this._client.getNotionalAndLeverageBrackets({ symbol: normalizedSymbol });
    const symbolLeverageBracket = Array.isArray(leverageBrackets)
      ? leverageBrackets.find((item) => item.symbol === normalizedSymbol) ?? leverageBrackets[0]
      : leverageBrackets;
    const maintenanceMarginRate = Number(symbolLeverageBracket?.brackets?.[0]?.maintMarginRatio ?? 0);
    const pricePrecision = this.parsePricePrecisionFromFilters(info.filters);
    const lotSizeFilter = info.filters.find((filter): filter is SymbolLotSizeFilter => filter.filterType === "LOT_SIZE");
    const marketLotSizeFilter = info.filters.find(
      (filter): filter is SymbolMarketLotSizeFilter => filter.filterType === "MARKET_LOT_SIZE"
    );
    const minNotionalFilter = info.filters.find(
      (filter): filter is FuturesSymbolMinNotionalFilter => filter.filterType === "MIN_NOTIONAL"
    );

    const tickSize = Number(info.filters.find((f): f is SymbolPriceFilter => f.filterType === "PRICE_FILTER")?.tickSize);
    const brackets = (symbolLeverageBracket?.brackets ?? []).map((b) => ({
      notionalFloor: Number(b.notionalFloor),
      notionalCap: Number(b.notionalCap),
      initialLeverage: Number(b.initialLeverage),
      maintMarginRatio: Number(b.maintMarginRatio),
    }));

    return {
      tickSize: Number.isFinite(tickSize) && tickSize > 0 ? tickSize : undefined,
      leverageBrackets: brackets,
      pricePrecision,
      basePrecision: info.quantityPrecision,
      quotePrecision: info.quotePrecision,
      minNotionalValue: Number(minNotionalFilter?.notional || 0),
      maxMktOrderQty: Number(marketLotSizeFilter?.maxQty || 0),
      maxLimitOrderQty: Number(lotSizeFilter?.maxQty || 0),
      maintenanceMarginRate,
    };
  }

  async getFeeRate(symbol: string): Promise<IFeeRate> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    const feeInfo = await this._client.getAccountCommissionRate({ symbol: normalizedSymbol });

    return {
      symbol,
      takerFeeRate: feeInfo.takerCommissionRate.toString(),
      makerFeeRate: feeInfo.makerCommissionRate.toString(),
    };
  }

  async placeOrder(params: IPlaceOrderParams): Promise<IPlaceOrderResponse> {
    const normalizedSymbol = this._normalizeSymbol(params.symbol);

    const payload: NewFuturesOrderParams<number> = {
      symbol: normalizedSymbol,
      side: this._mapOrderSide(params.orderSide),
      type: this._mapOrderType(params.orderType),
      newClientOrderId: params.clientOrderId,
    };

    if (params.orderType !== "market" && params.timeInForce) {
      payload.timeInForce = params.timeInForce;
    }

    let orderQuantity = typeof params.baseAmt === "number" ? params.baseAmt : undefined;

    if (typeof orderQuantity !== "number" && typeof params.quoteAmt === "number") {
      const markPrice = await this.getMarkPrice(params.symbol);
      if (markPrice > 0) {
        orderQuantity = Number((params.quoteAmt / markPrice).toFixed(6));
      }
    }

    if (typeof orderQuantity === "number") {
      payload.quantity = orderQuantity;
    }

    if (typeof params.orderPrice === "number") {
      payload.price = params.orderPrice;
    }

    const response = await this._client.submitNewOrder(payload);

    return {
      orderId: response.orderId?.toString() || response.clientOrderId,
      clientOrderId: response.clientOrderId,
    };
  }

  async getActiveOrders(symbol: string): Promise<IOrder[]> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    const orders = await this._client.getAllOpenOrders({ symbol: normalizedSymbol });
    return orders.map((order) => this._mapOrder(order, symbol));
  }

  async getTradeList(symbol: string, clientOrderId: string): Promise<ITrade[]> {
    const normalizedSymbol = this._normalizeSymbol(symbol);

    const order = await this._client.getOrder({
      symbol: normalizedSymbol,
      origClientOrderId: clientOrderId,
    });

    const trades = await this._client.getAccountTrades({
      symbol: normalizedSymbol,
      orderId: order.orderId,
    });

    return trades.map((trade) => this._mapTrade(trade, symbol));
  }

  async getOrderDetail(symbol: string, clientOrderId: string): Promise<IOrder | undefined> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    const order = await this._client.getOrder({
      symbol: normalizedSymbol,
      origClientOrderId: clientOrderId,
    });

    if (!order) return undefined;

    return this._mapOrder(order, symbol);
  }

  async cancelOrder(symbol: string, clientOrderId: string): Promise<ICancelOrderResponse> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    const response = await this._client.cancelOrder({
      symbol: normalizedSymbol,
      origClientOrderId: clientOrderId,
    });

    return {
      isSuccess: true,
      canceledOrderId: response.orderId?.toString(),
      canceledClientOrderId: response.clientOrderId,
    };
  }

  hookPriceListener(symbol: string, callback: TPriceListener): () => void {
    const id = generateRandomString(4);
    if (!this._priceListenerCallbacks[symbol]) this._priceListenerCallbacks[symbol] = {};
    this._priceListenerCallbacks[symbol][id] = callback;

    void this._subscribeMarkPrice(symbol);

    return () => {
      delete this._priceListenerCallbacks[symbol][id];
    };
  }

  hookPriceListenerWithTimestamp(symbol: string, callback: TPriceTimestampListener): () => void {
    const id = generateRandomString(4);
    if (!this._priceTimestampListenerCallbacks[symbol]) this._priceTimestampListenerCallbacks[symbol] = {};
    this._priceTimestampListenerCallbacks[symbol][id] = callback;

    void this._subscribeMarkPrice(symbol);

    return () => {
      delete this._priceTimestampListenerCallbacks[symbol][id];
    };
  }

  hookTradeListener(symbol: string, callback: TTradeListener): () => void {
    const id = generateRandomString(4);
    if (!this._tradeListenerCallbacks[symbol]) this._tradeListenerCallbacks[symbol] = {};
    this._tradeListenerCallbacks[symbol][id] = callback;

    void this._subscribeAggTrades(symbol).catch((error) => {
      console.error(`[BinanceExchange] Failed to subscribe aggTrade for ${symbol}:`, error);
    });

    return () => {
      delete this._tradeListenerCallbacks[symbol][id];
    };
  }

  hookOrderListener(callback: (order: IWSOrderUpdate) => void): () => void {
    const id = generateRandomString(4);
    this._orderListenerCallbacks[id] = callback;

    return () => {
      delete this._orderListenerCallbacks[id];
    };
  }

  hookPositionUpdateListener(callback: (update: IWSPositionUpdate) => void): () => void {
    const id = generateRandomString(4);
    this._positionUpdateCallbacks[id] = callback;
    return () => {
      delete this._positionUpdateCallbacks[id];
    };
  }

  private async _subscribeMarkPrice(symbol: string): Promise<void> {
    if (this._subscribedSymbols[symbol]) return;
    this._subscribedSymbols[symbol] = true;

    const normalizedSymbol = this._normalizeSymbol(symbol);
    await this._wsClient.subscribeMarkPrice(normalizedSymbol, "usdm", 1000);
  }

  private async _subscribeAggTrades(symbol: string): Promise<void> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    if (this._subscribedAggTradeSymbols[normalizedSymbol]) return;

    const existingSubscription = this._aggTradeSubscriptionPromises[normalizedSymbol];
    if (existingSubscription) return existingSubscription;

    const subscription = this._subscribeAggTradesWithRetry(normalizedSymbol).finally(() => {
      if (this._aggTradeSubscriptionPromises[normalizedSymbol] === subscription) {
        delete this._aggTradeSubscriptionPromises[normalizedSymbol];
      }
    });
    this._aggTradeSubscriptionPromises[normalizedSymbol] = subscription;
    return subscription;
  }

  private async _subscribeAggTradesWithRetry(normalizedSymbol: string): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= BinanceExchange.AGG_TRADE_SUBSCRIBE_MAX_ATTEMPTS; attempt++) {
      const ack = this._createAggTradeAckWaiter(normalizedSymbol);
      try {
        await this._wsClient.subscribeAggregateTrades(normalizedSymbol, "usdm");
        await ack.promise;

        this._subscribedAggTradeSymbols[normalizedSymbol] = true;
        this._lastAggTradeAt[normalizedSymbol] = Date.now();
        this._ensureAggTradeWatchdog();
        console.info(`[BinanceExchange] aggTrade subscription confirmed for ${normalizedSymbol}.`);
        return;
      } catch (error) {
        ack.cancel();
        lastError = error;
        this._subscribedAggTradeSymbols[normalizedSymbol] = false;
        console.warn(
          `[BinanceExchange] aggTrade subscription attempt ${attempt}/${BinanceExchange.AGG_TRADE_SUBSCRIBE_MAX_ATTEMPTS} failed for ${normalizedSymbol}:`,
          error
        );

        if (attempt < BinanceExchange.AGG_TRADE_SUBSCRIBE_MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, BinanceExchange.AGG_TRADE_SUBSCRIBE_RETRY_DELAY_MS * attempt));
        }
      }
    }

    delete this._lastAggTradeAt[normalizedSymbol];
    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to subscribe aggTrade for ${normalizedSymbol}`);
  }

  private _createAggTradeAckWaiter(normalizedSymbol: string): {
    promise: Promise<void>;
    cancel: () => void;
  } {
    this._rejectAggTradeAckWaiter(normalizedSymbol, new Error(`Superseded aggTrade subscription for ${normalizedSymbol}`));

    let waiter!: TAggTradeAckWaiter;
    const promise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._aggTradeAckWaiters.get(normalizedSymbol) === waiter) {
          this._aggTradeAckWaiters.delete(normalizedSymbol);
        }
        reject(
          new Error(
            `Timed out waiting ${BinanceExchange.AGG_TRADE_SUBSCRIBE_ACK_TIMEOUT_MS}ms for aggTrade ACK (${normalizedSymbol})`
          )
        );
      }, BinanceExchange.AGG_TRADE_SUBSCRIBE_ACK_TIMEOUT_MS);
      timer.unref?.();
      waiter = { resolve, reject, timer };
      this._aggTradeAckWaiters.set(normalizedSymbol, waiter);
    });
    // The socket connection itself may still be opening when the ACK timer expires.
    // Attach a handler immediately to avoid a transient unhandled rejection; callers
    // still await the original promise and receive the same rejection.
    void promise.catch(() => undefined);

    return {
      promise,
      cancel: () => {
        const current = this._aggTradeAckWaiters.get(normalizedSymbol);
        if (current !== waiter) return;
        clearTimeout(current.timer);
        this._aggTradeAckWaiters.delete(normalizedSymbol);
      },
    };
  }

  private _resolveAggTradeAckWaiter(normalizedSymbol: string): void {
    const waiter = this._aggTradeAckWaiters.get(normalizedSymbol);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this._aggTradeAckWaiters.delete(normalizedSymbol);
    waiter.resolve();
  }

  private _rejectAggTradeAckWaiter(normalizedSymbol: string, error: Error): void {
    const waiter = this._aggTradeAckWaiters.get(normalizedSymbol);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this._aggTradeAckWaiters.delete(normalizedSymbol);
    waiter.reject(error);
  }

  private _handleWsResponse(response: any): void {
    if (response?.wsKey !== BinanceExchange.AGG_TRADE_WS_KEY) return;
    if (response?.request?.method !== "SUBSCRIBE" || !Array.isArray(response.request.params)) return;

    for (const topic of response.request.params) {
      if (typeof topic !== "string" || !topic.toLowerCase().endsWith("@aggtrade")) continue;
      const normalizedSymbol = topic.slice(0, -"@aggTrade".length).toUpperCase();
      this._subscribedAggTradeSymbols[normalizedSymbol] = true;
      this._lastAggTradeAt[normalizedSymbol] = Date.now();
      this._resolveAggTradeAckWaiter(normalizedSymbol);
    }
  }

  private _rejectPendingAggTradeSubscriptions(error: Error): void {
    for (const normalizedSymbol of this._aggTradeAckWaiters.keys()) {
      this._rejectAggTradeAckWaiter(normalizedSymbol, error);
    }
  }

  private _ensureAggTradeWatchdog(): void {
    if (this._aggTradeWatchdogTimer) return;

    this._aggTradeWatchdogTimer = setInterval(() => {
      void this._runAggTradeWatchdog();
    }, BinanceExchange.AGG_TRADE_WATCHDOG_INTERVAL_MS);
    this._aggTradeWatchdogTimer.unref?.();
  }

  private _touchMarketWsEvent(): void {
    this._lastMarketWsEventAt = Date.now();
  }

  private async _runAggTradeWatchdog(): Promise<void> {
    if (this._aggTradeWatchdogRunning) return;
    this._aggTradeWatchdogRunning = true;

    try {
      const now = Date.now();
      const staleSymbols = Object.keys(this._subscribedAggTradeSymbols).filter((normalizedSymbol) => {
        if (!this._subscribedAggTradeSymbols[normalizedSymbol]) return false;
        const originalSymbol = this._toOriginalSymbol(normalizedSymbol);
        const hasListeners = Object.keys(this._tradeListenerCallbacks[originalSymbol] ?? {}).length > 0;
        const lastTickAt = this._lastAggTradeAt[normalizedSymbol] ?? 0;
        return hasListeners && now - lastTickAt >= BinanceExchange.AGG_TRADE_WATCHDOG_TIMEOUT_MS;
      });

      if (staleSymbols.length > 0) {
        // Move the deadline before starting REST calls so a slow request cannot create
        // overlapping watchdog executions for the same symbol.
        const staleSince = new Map(staleSymbols.map((symbol) => [symbol, this._lastAggTradeAt[symbol] ?? 0]));
        staleSymbols.forEach((symbol) => {
          this._lastAggTradeAt[symbol] = now;
        });

        await Promise.all(
          staleSymbols.map(async (normalizedSymbol) => {
            try {
              const ticker = await this._client.getSymbolPriceTickerV2({ symbol: normalizedSymbol });
              const restPrice = Number(ticker.price);
              if (!Number.isFinite(restPrice) || restPrice <= 0) {
                throw new Error(`Invalid REST price: ${ticker.price}`);
              }

              // A real WS tick may have arrived while REST was in flight. In that case
              // it is newer and the synthetic tick is no longer needed.
              if ((this._lastAggTradeAt[normalizedSymbol] ?? 0) > now) return;

              const originalSymbol = this._toOriginalSymbol(normalizedSymbol);
              const timestamp = Number(ticker.time ?? Date.now());
              const syntheticTrade: IWSTradeTick = {
                id: `rest-watchdog-${normalizedSymbol}-${timestamp}`,
                symbol: originalSymbol,
                price: restPrice,
                quantity: 0,
                // REST ticker has no aggressor-side information. Consumers currently
                // use the tick price; the zero quantity identifies this as synthetic.
                side: "buy",
                timestamp,
              };

              this._ltpPrices[originalSymbol] = restPrice;
              this._emitTradeToListeners(syntheticTrade);
              console.warn(
                `[BinanceExchange] No aggTrade tick for ${normalizedSymbol} in ${BinanceExchange.AGG_TRADE_WATCHDOG_TIMEOUT_MS}ms; emitted REST fallback at ${restPrice}.`
              );
            } catch (error) {
              // Preserve the previous timestamp so the next watchdog pass retries REST.
              this._lastAggTradeAt[normalizedSymbol] = staleSince.get(normalizedSymbol) ?? 0;
              console.error(`[BinanceExchange] aggTrade watchdog REST fallback failed for ${normalizedSymbol}:`, error);
            }
          })
        );
      }

      // Never tear down usdmMarket just because one symbol is quiet. aggTrade only
      // fires when trades happen; markPrice@1s on the same socket is the health signal.
      // Reconnecting on per-symbol silence causes a reconnect death spiral.
      this._maybeReconnectDeadMarketWs(now);
    } finally {
      this._aggTradeWatchdogRunning = false;
    }
  }

  private _maybeReconnectDeadMarketWs(now: number): void {
    if (this._aggTradeReconnectInProgress) return;

    const ws = this._wsClient.getWsStore().getWs(BinanceExchange.AGG_TRADE_WS_KEY);
    if (!ws) {
      console.warn("[BinanceExchange] aggTrade watchdog found no market WebSocket; resubscribing topics.");
      for (const normalizedSymbol of Object.keys(this._subscribedAggTradeSymbols)) {
        this._subscribedAggTradeSymbols[normalizedSymbol] = false;
        void this._subscribeAggTrades(normalizedSymbol).catch((error) => {
          console.error(`[BinanceExchange] Failed to resubscribe aggTrade for ${normalizedSymbol}:`, error);
        });
      }
      return;
    }

    // No market events yet (still connecting) — give the socket time to start ticking.
    if (this._lastMarketWsEventAt <= 0) return;

    const marketSilenceMs = now - this._lastMarketWsEventAt;
    if (marketSilenceMs < BinanceExchange.MARKET_WS_HEALTH_TIMEOUT_MS) return;

    if (now - this._lastAggTradeReconnectAt < BinanceExchange.AGG_TRADE_RECONNECT_COOLDOWN_MS) {
      return;
    }

    this._aggTradeReconnectInProgress = true;
    this._lastAggTradeReconnectAt = now;
    console.warn(
      `[BinanceExchange] Market WebSocket silent for ${marketSilenceMs}ms; reconnecting usdmMarket.`
    );

    const reconnectableWs = ws as typeof ws & { terminate?: () => void };
    if (typeof reconnectableWs.terminate === "function") reconnectableWs.terminate();
    else reconnectableWs.close();
  }

  private _normalizeSymbol(symbol: string): string {
    const normalized = symbol.replace(/[_\s-]/g, "").toUpperCase();
    if (!this._normalizedToOriginalSymbol[normalized]) {
      this._normalizedToOriginalSymbol[normalized] = symbol;
    }
    return normalized;
  }

  private _toOriginalSymbol(normalized: string): string {
    return this._normalizedToOriginalSymbol[normalized] || normalized;
  }

  private _getClientNetworkKey(): BinanceNetworkKey {
    const client = this._client as unknown as { clientId?: string };
    if (client && typeof client.clientId === "string" && client.clientId.length > 0) {
      return client.clientId as BinanceNetworkKey;
    }
    return "usdm";
  }

  private _mapResolution(resolution: TCandleResolution): KlineInterval {
    const mapping: Record<TCandleResolution, KlineInterval> = {
      "1Min": "1m",
      "3Min": "3m",
      "5Min": "5m",
      "15Min": "15m",
      "30Min": "30m",
      "60Min": "1h",
      "4Hour": "4h",
      "8Hour": "8h",
      "1Day": "1d",
      "1Week": "1w",
      "1Month": "1M",
    };

    return mapping[resolution];
  }

  private _resolutionToMs(resolution: TCandleResolution): number | undefined {
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;

    const mapping: Partial<Record<TCandleResolution, number>> = {
      "1Min": minute,
      "3Min": 3 * minute,
      "5Min": 5 * minute,
      "15Min": 15 * minute,
      "30Min": 30 * minute,
      "60Min": hour,
      "4Hour": 4 * hour,
      "8Hour": 8 * hour,
      "1Day": day,
      "1Week": 7 * day,
      "1Month": 30 * day,
    };

    return mapping[resolution];
  }

  private _mapBinancePosition(position: any, originalSymbol: string): IPosition | undefined {
    const rawPositionAmt = Number(position.positionAmt);
    const size = Math.abs(rawPositionAmt);
    if (!size) return undefined;

    const normalizedPositionSide = position.positionSide?.toLowerCase();
    let side: TPositionSide;
    if (normalizedPositionSide === "short" || normalizedPositionSide === "long") {
      side = normalizedPositionSide;
    } else {
      side = rawPositionAmt < 0 ? "short" : "long";
    }
    const notional = Math.abs(Number(position.notional));
    const initialMargin = Number(position.initialMargin || position.positionInitialMargin || 0);
    const leverage = initialMargin ? Math.abs(notional / initialMargin) : 0;
    const marginMode: TPositionType = Number(position.isolatedMargin) > 0 ? "isolated" : "cross";

    const key = this._symbolSideKey(originalSymbol, side);
    let id = this._symbolSideToPositionId.get(key);
    if (!id) {
      id = Date.now();
      this._symbolSideToPositionId.set(key, id);
    }

    const mapped: IPosition = {
      id,
      symbol: originalSymbol,
      size,
      side,
      notional,
      leverage,
      unrealizedPnl: Number(position.unRealizedProfit || 0),
      realizedPnl: 0,
      avgPrice: Number(position.entryPrice),
      closePrice: undefined,
      liquidationPrice: Number(position.liquidationPrice || 0),
      maintenanceMargin: Number(position.maintMargin || 0),
      initialMargin,
      marginMode,
      createTime: position.updateTime,
      updateTime: position.updateTime,
    };

    this._positionMetaById.set(id, {
      symbol: originalSymbol,
      side,
      leverage,
      marginMode,
      liquidationPrice: mapped.liquidationPrice,
      maintenanceMargin: mapped.maintenanceMargin,
      initialMargin,
      notional,
      size,
      avgPrice: mapped.avgPrice,
      createTime: mapped.createTime,
    });

    return mapped;
  }

  private _mapOrderSide(side: TOrderSide): "BUY" | "SELL" {
    return side === "buy" ? "BUY" : "SELL";
  }

  private _mapOrderType(type: TOrderType) {
    return type === "market" ? "MARKET" : "LIMIT";
  }

  private _mapOrderStatus(status: string): TOrderStatus {
    const map: Record<string, TOrderStatus> = {
      NEW: "open",
      PARTIALLY_FILLED: "partially_filled",
      FILLED: "filled",
      CANCELED: "canceled",
      REJECTED: "canceled",
      EXPIRED: "canceled",
      EXPIRED_IN_MATCH: "canceled",
    };

    return map[status] || "unknown";
  }

  private _mapOrder(order: any, originalSymbol: string): IOrder {
    return {
      id: order.orderId?.toString() || order.clientOrderId,
      symbol: originalSymbol,
      clientOrderId: order.clientOrderId,
      status: this._mapOrderStatus(order.status || order.orderStatus),
      type: order.type?.toLowerCase() as TOrderType || "limit",
      side: (order.side?.toLowerCase() || "buy") as TOrderSide,
      avgPrice: Number(order.avgPrice || order.price || 0),
      orderQuantity: Number(order.origQty || order.quantity || 0),
      execQty: Number(order.executedQty || order.executedQuantity || 0),
      execValue: Number(order.cumQuote || order.cumulativeQuote || 0),
      fee: {
        currency: order.commissionAsset || "USDT",
        amt: Number(order.commission || 0),
      },
      createdTs: order.createTime || order.updateTime || order.time || Date.now(),
      updateTs: order.updateTime || order.time || Date.now(),
    };
  }

  private _mapTrade(trade: any, originalSymbol: string): ITrade {
    const realizedPnl = trade.realizedPnl != null ? Number(trade.realizedPnl) : undefined;
    return {
      quantity: Number(trade.qty),
      id: trade.id.toString(),
      orderId: trade.orderId.toString(),
      price: Number(trade.price),
      timestamp: trade.time,
      side: trade.side?.toLowerCase() as TOrderSide,
      symbol: originalSymbol,
      takerOrMaker: trade.maker ? "maker" : "taker",
      cost: Number(trade.quoteQty),
      fee: {
        currency: trade.commissionAsset,
        amt: Number(trade.commission),
      },
      realizedPnl,
    };
  }

  private _mapWsEvents() {
    this._wsClient.on("open", ({ wsKey }) => {
      console.info(`[BinanceExchange] WebSocket opened (${wsKey}).`);
      if (wsKey === BinanceExchange.AGG_TRADE_WS_KEY) {
        this._touchMarketWsEvent();
      }
    });
    this._wsClient.on("reconnecting", ({ wsKey }) => {
      console.warn(`[BinanceExchange] WebSocket reconnecting (${wsKey}).`);
      if (wsKey === BinanceExchange.AGG_TRADE_WS_KEY) {
        Object.keys(this._subscribedAggTradeSymbols).forEach((symbol) => {
          this._subscribedAggTradeSymbols[symbol] = false;
        });
        this._rejectPendingAggTradeSubscriptions(new Error("aggTrade WebSocket disconnected before subscription ACK"));
      }
    });
    this._wsClient.on("reconnected", ({ wsKey }) => {
      console.info(`[BinanceExchange] WebSocket reconnected (${wsKey}).`);
      if (wsKey === BinanceExchange.AGG_TRADE_WS_KEY) {
        this._aggTradeReconnectInProgress = false;
        this._touchMarketWsEvent();
        Object.keys(this._subscribedAggTradeSymbols).forEach((symbol) => {
          this._subscribedAggTradeSymbols[symbol] = false;
          void this._subscribeAggTrades(symbol).catch((error) => {
            console.error(`[BinanceExchange] Failed to confirm aggTrade after reconnect for ${symbol}:`, error);
          });
        });
      }
    });
    this._wsClient.on("close", ({ wsKey }) => {
      console.warn(`[BinanceExchange] WebSocket closed (${wsKey}).`);
      if (wsKey === BinanceExchange.AGG_TRADE_WS_KEY) {
        this._aggTradeReconnectInProgress = false;
        this._rejectPendingAggTradeSubscriptions(new Error("aggTrade WebSocket closed before subscription ACK"));
      }
    });
    this._wsClient.on("response", (response) => {
      this._handleWsResponse(response);
    });
    this._wsClient.on("exception", (event) => {
      console.error(`[BinanceExchange] WebSocket exception (${event.wsKey}):`, event);
      if (event.wsKey === BinanceExchange.AGG_TRADE_WS_KEY) {
        const message = event?.error?.msg ?? event?.error?.message ?? event?.msg ?? "aggTrade subscription rejected";
        this._rejectPendingAggTradeSubscriptions(new Error(String(message)));
      }
    });

    this._wsClient.on("formattedMessage", (event: any) => {
      if (!event?.eventType) return;

      if (event.eventType === "markPriceUpdate") {
        this._handleMarkPriceEvent(event);
      } else if (event.eventType === "aggTrade") {
        this._handleAggTradeEvent(event);
      } else if (event.eventType === "ORDER_TRADE_UPDATE") {
        this._handleOrderTradeEvent(event);
      } else if (event.eventType === "ACCOUNT_UPDATE") {
        this._handleAccountUpdateEvent(event);
      }
    });
  }

  private _handleAccountUpdateEvent(event: any): void {
    const updateData = event.updateData ?? event.a;
    const positions = updateData?.updatedPositions ?? updateData?.P ?? [];
    if (!Array.isArray(positions) || positions.length === 0) return;

    const eventTime = event.eventTime ?? event.E ?? Date.now();

    for (const pos of positions) {
      const positionAmount = Number(pos.positionAmount ?? pos.pa ?? 0);
      const size = Math.abs(positionAmount);
      if (size <= 0) continue;

      const symbol = pos.symbol ?? pos.s;
      const originalSymbol = this._toOriginalSymbol(symbol);
      const entryPrice = Number(pos.entryPrice ?? pos.ep ?? 0);
      const positionSideRaw = (pos.positionSide ?? pos.ps ?? "BOTH").toString().toUpperCase();

      let side: TPositionSide;
      if (positionSideRaw === "LONG") side = "long";
      else if (positionSideRaw === "SHORT") side = "short";
      else side = positionAmount > 0 ? "long" : "short";

      const update: IWSPositionUpdate = {
        symbol: originalSymbol,
        side,
        size,
        avgPrice: entryPrice,
        updateTime: eventTime,
      };
      Object.values(this._positionUpdateCallbacks).forEach((cb) => {
        try {
          cb(update);
        } catch (err) {
          console.warn("[BinanceExchange] positionUpdate callback error:", err);
        }
      });
    }
  }

  private _handleMarkPriceEvent(event: any) {
    this._touchMarketWsEvent();
    const originalSymbol = this._toOriginalSymbol(event.symbol);
    const markPrice = Number(event.markPrice);
    this._prices[originalSymbol] = markPrice;

    const timestamp = event.eventTime || Date.now();

    if (this._priceListenerCallbacks[originalSymbol]) {
      Object.values(this._priceListenerCallbacks[originalSymbol]).forEach((callback) => callback(markPrice));
    }

    if (this._priceTimestampListenerCallbacks[originalSymbol]) {
      Object.values(this._priceTimestampListenerCallbacks[originalSymbol]).forEach((callback) => callback(markPrice, timestamp));
    }
  }

  private _handleAggTradeEvent(event: any) {
    this._touchMarketWsEvent();
    const normalizedSymbol = this._normalizeSymbol(event.symbol);
    const originalSymbol = this._toOriginalSymbol(normalizedSymbol);
    this._lastAggTradeAt[normalizedSymbol] = Date.now();

    const trade: IWSTradeTick = {
      id: String(event.tradeId),
      symbol: originalSymbol,
      price: Number(event.price),
      quantity: Number(event.quantity),
      timestamp: Number(event.time ?? event.eventTime ?? Date.now()),
      side: event.maker ? "sell" : "buy",
    };

    const ltp = Number(trade.price);
    if (Number.isFinite(ltp)) this._ltpPrices[originalSymbol] = ltp;

    this._emitTradeToListeners(trade);
  }

  private _emitTradeToListeners(trade: IWSTradeTick): void {
    const originalSymbol = trade.symbol;
    if (this._tradeListenerCallbacks[originalSymbol]) {
      Object.values(this._tradeListenerCallbacks[originalSymbol]).forEach((callback) => {
        try {
          callback(trade);
        } catch (error) {
          console.error(`[BinanceExchange] Trade callback failed for ${originalSymbol}:`, error);
        }
      });
    }
  }

  private _handleOrderTradeEvent(event: any) {
    const order = event.order;
    if (!order) return;

    const originalSymbol = this._toOriginalSymbol(order.symbol);
    const positionSideRaw = String(order.positionSide ?? "").toUpperCase();
    const orderSideRaw = String(order.orderSide ?? order.side ?? "").toUpperCase();

    const longKey = this._symbolSideKey(originalSymbol, "long");
    const shortKey = this._symbolSideKey(originalSymbol, "short");
    const longPositionId = this._symbolSideToPositionId.get(longKey);
    const shortPositionId = this._symbolSideToPositionId.get(shortKey);

    let positionSide: TPositionSide | undefined;
    if (positionSideRaw === "LONG") {
      positionSide = "long";
    } else if (positionSideRaw === "SHORT") {
      positionSide = "short";
    } else if (longPositionId && !shortPositionId) {
      // One-way mode (positionSide=BOTH) with a single active position on this symbol.
      positionSide = "long";
    } else if (!longPositionId && shortPositionId) {
      positionSide = "short";
    } else if (longPositionId && shortPositionId) {
      // Hedge mode fallback when Binance does not provide LONG/SHORT. Infer from order side.
      if (orderSideRaw === "SELL") positionSide = "long";
      else if (orderSideRaw === "BUY") positionSide = "short";
    }

    const key = positionSide ? this._symbolSideKey(originalSymbol, positionSide) : undefined;
    const positionId = key ? this._symbolSideToPositionId.get(key) : undefined;

    const update: IWSOrderUpdate = {
      orderId: order.orderId.toString(),
      clientOrderId: order.clientOrderId,
      orderStatus: this._mapOrderStatus(order.orderStatus),
      symbol: originalSymbol,
      positionSide,
      realizedPnl: Number(order.realisedProfit ?? order.realizedProfit ?? 0),
      executionPrice: Number(order.averagePrice ?? order.lastFilledPrice ?? order.avgPrice ?? 0),
      updateTime: order.orderTradeTime || event.eventTime || Date.now(),
    };

    Object.values(this._orderListenerCallbacks).forEach((callback) => callback(update));

    if (!positionId) return;

    const meta = this._positionMetaById.get(positionId);
    if (!meta) return;

    const isClosingOrder =
      order.isReduceOnly ||
      (meta.side === "long" && order.orderSide === "SELL") ||
      (meta.side === "short" && order.orderSide === "BUY");

    if (!isClosingOrder || order.orderStatus !== "FILLED") return;

    const lastFilled = Number(order.lastFilledPrice || 0);
    const average = Number(order.averagePrice || 0);
    const closePrice = average > 0 ? average : lastFilled > 0 ? lastFilled : meta.avgPrice;
    const fillBasedPnl = calc_UnrealizedPnl(
      { ...meta, size: meta.size, side: meta.side, avgPrice: meta.avgPrice } as IPosition,
      closePrice,
    );
    const wsRp = Number(order.realisedProfit || 0);
    const realizedPnl = Number.isFinite(fillBasedPnl) ? fillBasedPnl : wsRp;

    const closedPosition: IPosition = {
      id: positionId,
      symbol: meta.symbol,
      size: meta.size,
      side: meta.side,
      notional: meta.notional,
      leverage: meta.leverage,
      unrealizedPnl: 0,
      realizedPnl,
      avgPrice: meta.avgPrice,
      closePrice,
      liquidationPrice: meta.liquidationPrice,
      maintenanceMargin: meta.maintenanceMargin,
      initialMargin: meta.initialMargin,
      marginMode: meta.marginMode,
      createTime: meta.createTime,
      updateTime: order.orderTradeTime || Date.now(),
    };

    this._recentClosedPositions.set(positionId, closedPosition);
    this._trimClosedPositionsCache();

    if (key) this._symbolSideToPositionId.delete(key);
    const metaSnapshot = { ...meta };
    this._positionMetaById.delete(positionId);
    this._closedPositionMetaById.set(positionId, metaSnapshot);
  }

  private _trimClosedPositionsCache() {
    const MAX_CACHE = 100;
    if (this._recentClosedPositions.size <= MAX_CACHE) return;

    const sortedKeys = Array.from(this._recentClosedPositions.values())
      .sort((a, b) => b.updateTime - a.updateTime)
      .map((pos) => pos.id);

    while (this._recentClosedPositions.size > MAX_CACHE) {
      const key = sortedKeys.pop();
      if (typeof key === "number") {
        this._recentClosedPositions.delete(key);
      } else {
        break;
      }
    }
  }

  private _symbolSideKey(symbol: string, side: TPositionSide): string {
    return `${symbol.toUpperCase()}::${side}`;
  }

  private async _getSymbolExchangeInfo(symbol: string): Promise<FuturesSymbolExchangeInfo> {
    const normalizedSymbol = this._normalizeSymbol(symbol);
    if (this._symbolInfoCache.has(normalizedSymbol)) {
      return this._symbolInfoCache.get(normalizedSymbol)!;
    }

    if (!this._exchangeInfoPromise) {
      this._exchangeInfoPromise = this._client.getExchangeInfo().then((info) => {
        info.symbols.forEach((item) => {
          this._symbolInfoCache.set(item.symbol, item);
        });
      });
    }

    await this._exchangeInfoPromise;
    const cached = this._symbolInfoCache.get(normalizedSymbol);
    if (!cached) throw new Error(`No exchange info found for ${symbol}`);
    return cached;
  }

  /**
   * Reconstruct position history from income (REALIZED_PNL) and force orders (liquidations).
   * Force orders provide size, close price, side; income provides realized PnL.
   */
  private async _reconstructPositionHistoryFromIncomeAndForceOrders(symbol: string): Promise<IPosition[]> {
    const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const normalizedSymbol = this._normalizeSymbol(symbol);

    const [forceOrders, incomeList] = await Promise.all([
      this._client.getForceOrders({
        symbol: normalizedSymbol,
        startTime: threeDaysAgo,
        autoCloseType: "LIQUIDATION",
      }),
      this._client.getIncomeHistory({
        symbol: normalizedSymbol,
        incomeType: "REALIZED_PNL",
        startTime: threeDaysAgo,
        limit: 1000,
      }),
    ]);

    const incomeByTime = incomeList;

    const MATCH_MS = 120_000; // 2 min window to match income to force order otherwise it's too far
    const positions: IPosition[] = forceOrders.map((fo) => {
      const foTime = fo.time;
      const matchedIncome = incomeByTime.filter(
        (i) => Math.abs((i.time as number) - foTime) <= MATCH_MS
      );
      const realizedPnl = matchedIncome.reduce((sum, i) => sum + Number(i.income ?? 0), 0);

      // Force order SELL closes a LONG; BUY closes a SHORT
      const side: TPositionSide = (fo.side?.toUpperCase() === "SELL" ? "long" : "short") as TPositionSide;
      const executedQty = Number(fo.executedQty ?? 0);
      const avgPrice = Number(fo.avgPrice ?? 0);
      const cumQuote = Number(fo.cumQuote ?? 0);

      return {
        id: fo.orderId,
        symbol: this._toOriginalSymbol(fo.symbol),
        size: executedQty,
        side,
        notional: cumQuote,
        leverage: 0,
        unrealizedPnl: 0,
        realizedPnl,
        avgPrice,
        closePrice: avgPrice,
        liquidationPrice: 0,
        maintenanceMargin: 0,
        initialMargin: 0,
        marginMode: "isolated",
        createTime: foTime,
        updateTime: fo.updateTime ?? foTime,
      } satisfies IPosition;
    });

    return positions.sort((a, b) => b.updateTime - a.updateTime);
  }

  private async _buildClosedPositionFromRest(positionId: number): Promise<IPosition | undefined> {
    const meta = this._closedPositionMetaById.get(positionId) || this._positionMetaById.get(positionId);
    if (!meta) return undefined;

    const normalizedSymbol = this._normalizeSymbol(meta.symbol);
    const trades = await this._client.getAccountTrades({
      symbol: normalizedSymbol,
      limit: 50,
      startTime: meta.createTime,
    });

    const relevantTrades = trades
      .filter((trade: FuturesPositionTrade) => {
        if (!trade.positionSide || trade.positionSide === "BOTH") return true;
        return trade.positionSide.toLowerCase() === meta.side;
      })
      .sort((a, b) => a.time - b.time);

    if (!relevantTrades.length) return undefined;

    const closeSide = meta.side === "long" ? "SELL" : "BUY";
    const closingTrades = relevantTrades.filter((trade) => String(trade.side).toUpperCase() === closeSide);
    const fillTrades = closingTrades.length ? closingTrades : relevantTrades;
    const finalTrade = fillTrades[fillTrades.length - 1];
    const closePrice = Number(finalTrade.price);
    const fillBasedPnl = calc_UnrealizedPnl(
      { ...meta, size: meta.size, side: meta.side, avgPrice: meta.avgPrice } as IPosition,
      closePrice,
    );
    const summedPnl = fillTrades.reduce((sum, trade) => sum + Number(trade.realizedPnl || 0), 0);
    const realizedPnl = Number.isFinite(fillBasedPnl) ? fillBasedPnl : summedPnl;

    const closedPosition: IPosition = {
      id: positionId,
      symbol: meta.symbol,
      size: meta.size,
      side: meta.side,
      notional: meta.notional,
      leverage: meta.leverage,
      unrealizedPnl: 0,
      realizedPnl,
      avgPrice: meta.avgPrice,
      closePrice,
      liquidationPrice: meta.liquidationPrice,
      maintenanceMargin: meta.maintenanceMargin,
      initialMargin: meta.initialMargin,
      marginMode: meta.marginMode,
      createTime: meta.createTime,
      updateTime: finalTrade.time,
    };

    this._recentClosedPositions.set(positionId, closedPosition);
    this._trimClosedPositionsCache();
    this._closedPositionMetaById.set(positionId, meta);

    return closedPosition;
  }
}

export default BinanceExchange;
