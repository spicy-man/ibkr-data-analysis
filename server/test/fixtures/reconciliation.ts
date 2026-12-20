export const day = "2025-01-01";
export const stock = (qty: number, cost: number, id = "1") =>
  `<OpenPosition currency="USD" assetCategory="STK" conid="${id}" position="${qty}" costBasisMoney="${cost}"/>`;
export const option = (qty: number, cost: number, id = "2") =>
  `<OpenPosition currency="USD" assetCategory="OPT" conid="${id}" underlyingConid="1" position="${qty}" costBasisMoney="${cost}" multiplier="100" expiry="20250101"/>`;
export function trade(id: string, qty: number, price: number, realized = 0, extra = "", date = day) {
  return `<Trade currency="USD" assetCategory="STK" conid="1" tradeID="${id}" tradeDate="${date}"
    quantity="${qty}" tradePrice="${price}" fifoPnlRealized="${realized}" ${extra}/>`;
}
export const buys = trade("a",100,100) + trade("b",100,120) + trade("c",-100,130,3000);
export function leg(id: string, qty: number, price: number, pnl: number, close: boolean, notes = "", conid = "2", put = false) {
  return `<Trade currency="USD" assetCategory="OPT" conid="${conid}" underlyingConid="1" tradeID="${id}"
    tradeDate="${day}" tradePrice="${price}" quantity="${qty}" proceeds="${-qty * price * 100}" multiplier="100"
    fifoPnlRealized="${pnl}" openCloseIndicator="${close ? "C" : "O"}" notes="${notes}"
    strike="${put ? 90 : 100}" putCall="${put ? "P" : "C"}"/>`;
}
export function statement(positions = "", trades = "", cash = "", actions = "", date = day, account = "U0000001") {
  return `<FlexStatement fromDate="${day}" toDate="${date}" accountId="${account}">
    <OpenPositions>${positions}</OpenPositions><Trades>${trades}</Trades>
    <CashTransactions>${cash}</CashTransactions><CorporateActions>${actions}</CorporateActions></FlexStatement>`;
}
export const opening = (positions = "", account = "U0000001") =>
  `<FlexStatement toDate="20241231" accountId="${account}"><OpenPositions>${positions}</OpenPositions></FlexStatement>`;
export const xml = (body: string) => "<FlexQueryResponse><FlexStatements>" + body + "</FlexStatements></FlexQueryResponse>";
export const action = (type: string, qty: number, ratio: string, extra = "") =>
  `<CorporateAction currency="USD" assetCategory="STK" reportDate="${day}" conid="1" transactionID="act"
    type="${type}" quantity="${qty}" ratio="${ratio}" ${extra}/>`;
