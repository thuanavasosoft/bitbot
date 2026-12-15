import dotenv from 'dotenv';
import TelegramService from "@/services/telegram.service";
import ExchangeService from '@/services/exchange-service/exchange-service';
import CombinationBot from '@/bot/combination-bot/combination-bot';

const args = process.argv.slice(2);
console.log("Command line arguments: ", args);


async function runProgram() {
  try {
    dotenv.config();

    await TelegramService.initialize();

    const botMode = process.env.BOT_MODE;
    console.log("BOT MODE: ", botMode);

    let symbols: string[];
    if (botMode === "combination_bot") {
      symbols = [];
      for (let i = 1; process.env[`COMB_BOT_${i}_SYMBOL`]; i++) {
        const s = (process.env[`COMB_BOT_${i}_SYMBOL`] || "").trim();
        if (s) symbols.push(s);
      }
      if (symbols.length === 0) throw "At least one bot required. Set COMB_BOT_1_SYMBOL (and optionally COMB_BOT_2_SYMBOL, ...).";
    } else {
      const symbol = process.env.SYMBOL;
      const symbolsEnv = process.env.SYMBOLS?.split(",") || [];
      if (!symbol && !symbolsEnv.length) throw "PLEASE SPECIFY EITHER SYMBOL OR SYMBOLS ACCORDING TO THE BOT";
      symbols = symbol ? [symbol] : symbolsEnv;
    }

    await ExchangeService.configure(
      process.env.API_KEY!,
      process.env.API_SECRET!,
      symbols,
    );

    // let lastTrade: any = null;
    // setInterval(() => {
    //   console.log("Last trade: ", lastTrade);
    // }, 2000);

    // ExchangeService.hookTradeListener(args[0], (trade) => {
    //   lastTrade = trade;
    // });

    // await new Promise(resolve => setTimeout(resolve, 1000000000)); // Wait for 1 second

    if (botMode === "combination_bot") {
      const bot = new CombinationBot();
      await bot.startMakeMoney();
    }

  } catch (error) {
    console.log("Program error: ", error);

    if (error instanceof Error) {
      console.log(`Error: ${error.message}`);
      TelegramService.queueMsg(`Error: ${error.message}`);
    } else {
      TelegramService.queueMsg(`An unknown error occurred. ${typeof error === "string" ? error : JSON.stringify(error)}`);
      console.log(`An unknown error occurred.: `, error);
    }
    await new Promise(resolve => setTimeout(resolve, 10000)); // Wait for 10 seconds
    process.exit(0);
  }
}

runProgram();