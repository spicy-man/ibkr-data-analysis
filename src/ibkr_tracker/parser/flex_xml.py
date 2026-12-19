"""Boundary parser for IBKR Flex Query XML statements (multi-account, USD-only)."""

from __future__ import annotations

import hashlib
import xml.etree.ElementTree as ET
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path

from ibkr_tracker.models.domain import (
    AssetCategory,
    CashTransactionRecord,
    ParsedFlexReport,
    ParsedWarning,
    PositionSnapshot,
    TradeRecord,
)

REQUIRED_CURRENCY = "USD"
SUPPORTED_ASSET_CATEGORIES = {AssetCategory.STK.value, AssetCategory.OPT.value}
ALLOWED_TRADE_LEVELS = {"", "EXECUTION"}
ALLOWED_CASH_LEVELS = {"", "DETAIL"}


class FlexParseError(ValueError):
    """Raised when an IBKR Flex Query XML payload violates structural invariants."""


def _parse_date(raw: str | None, *, field_name: str, required: bool = True) -> date | None:
    text = (raw or "").strip()
    if not text:
        if required:
            raise FlexParseError(f"Missing required date attribute '{field_name}'")
        return None
    if ";" in text:
        text = text.split(";", 1)[0].strip()
    if " " in text:
        text = text.split(" ", 1)[0].strip()

    try:
        if len(text) == 8 and text.isdigit():
            return date(int(text[0:4]), int(text[4:6]), int(text[6:8]))
        return date.fromisoformat(text)
    except ValueError as exc:
        raise FlexParseError(f"Invalid date '{raw}' for attribute '{field_name}'") from exc


def _parse_decimal(
    raw: str | None,
    *,
    field_name: str,
    default: Decimal | None = None,
) -> Decimal:
    text = (raw or "").strip().replace(",", "")
    if not text:
        if default is not None:
            return default
        raise FlexParseError(f"Missing required numeric attribute '{field_name}'")
    try:
        return Decimal(text)
    except InvalidOperation as exc:
        raise FlexParseError(f"Invalid decimal '{raw}' for attribute '{field_name}'") from exc


def _deterministic_id(prefix: str, parts: list[str]) -> str:
    payload = "|".join(parts).encode("utf-8")
    digest = hashlib.sha256(payload).hexdigest()[:24]
    return f"{prefix}_{digest}"


def _resolve_underlying(
    *,
    asset_category: AssetCategory,
    conid: str,
    symbol: str,
    underlying_conid_raw: str,
    underlying_symbol_raw: str,
) -> tuple[str, str]:
    if asset_category is AssetCategory.STK:
        return conid, symbol
    if not underlying_conid_raw:
        raise FlexParseError(
            f"Option '{symbol}' (conid={conid}) is missing required 'underlyingConid'"
        )
    underlying_symbol = underlying_symbol_raw or symbol.split()[0]
    return underlying_conid_raw, underlying_symbol


def parse_flex_xml(xml_bytes: bytes) -> ParsedFlexReport:
    """Parse raw IBKR Flex Query XML bytes into validated domain records."""
    if not xml_bytes or not xml_bytes.strip():
        raise FlexParseError("Empty XML payload")

    sha256 = hashlib.sha256(xml_bytes).hexdigest()
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise FlexParseError(f"Malformed XML: {exc}") from exc

    if root.tag != "FlexQueryResponse":
        raise FlexParseError(f"Expected root tag 'FlexQueryResponse', got '{root.tag}'")

    query_name = root.attrib.get("queryName", "").strip()
    generated_at = root.attrib.get("whenGenerated", "").strip()

    statements = root.findall("./FlexStatements/FlexStatement")
    if not statements:
        raise FlexParseError("No <FlexStatement> nodes found in FlexQueryResponse")

    account_ids: list[str] = []
    from_dates: list[date] = []
    to_dates: list[date] = []
    positions: list[PositionSnapshot] = []
    trades: list[TradeRecord] = []
    cash_transactions: list[CashTransactionRecord] = []
    warnings: list[ParsedWarning] = []

    for stmt in statements:
        account_id = stmt.attrib.get("accountId", "").strip()
        if not account_id:
            raise FlexParseError("<FlexStatement> is missing required 'accountId'")
        if account_id not in account_ids:
            account_ids.append(account_id)

        stmt_from = _parse_date(stmt.attrib.get("fromDate"), field_name="fromDate", required=False)
        stmt_to = _parse_date(stmt.attrib.get("toDate"), field_name="toDate", required=False)
        if stmt_from is not None:
            from_dates.append(stmt_from)
        if stmt_to is not None:
            to_dates.append(stmt_to)

        _parse_open_positions(
            stmt=stmt,
            account_id=account_id,
            default_snapshot_date=stmt_to,
            positions=positions,
            warnings=warnings,
        )
        _parse_trades(
            stmt=stmt,
            account_id=account_id,
            trades=trades,
            warnings=warnings,
        )
        _parse_cash_transactions(
            stmt=stmt,
            account_id=account_id,
            cash_transactions=cash_transactions,
            warnings=warnings,
        )

    return ParsedFlexReport(
        sha256=sha256,
        query_name=query_name,
        generated_at=generated_at,
        account_ids=tuple(account_ids),
        statement_from=min(from_dates) if from_dates else None,
        statement_to=max(to_dates) if to_dates else None,
        positions=tuple(positions),
        trades=tuple(trades),
        cash_transactions=tuple(cash_transactions),
        warnings=tuple(warnings),
    )


def parse_flex_xml_file(path: Path) -> ParsedFlexReport:
    """Read and parse an IBKR Flex Query XML file from disk."""
    return parse_flex_xml(path.read_bytes())


def _parse_open_positions(
    *,
    stmt: ET.Element,
    account_id: str,
    default_snapshot_date: date | None,
    positions: list[PositionSnapshot],
    warnings: list[ParsedWarning],
) -> None:
    for elem in stmt.findall("./OpenPositions/OpenPosition"):
        level = elem.attrib.get("levelOfDetail", "").strip().upper()
        if level and level != "SUMMARY":
            continue

        row_account = elem.attrib.get("accountId", "").strip() or account_id
        symbol = elem.attrib.get("symbol", "").strip()
        currency = elem.attrib.get("currency", "").strip().upper()
        conid = elem.attrib.get("conid", "").strip()

        if currency != REQUIRED_CURRENCY:
            warnings.append(
                ParsedWarning(
                    account_id=row_account,
                    section="OpenPositions",
                    reason=f"Skipped non-USD position (currency={currency or 'EMPTY'})",
                    symbol=symbol or None,
                    currency=currency or None,
                    raw_id=conid or None,
                )
            )
            continue

        raw_category = elem.attrib.get("assetCategory", "").strip().upper()
        if raw_category not in SUPPORTED_ASSET_CATEGORIES:
            warnings.append(
                ParsedWarning(
                    account_id=row_account,
                    section="OpenPositions",
                    reason=f"Skipped unsupported assetCategory={raw_category or 'EMPTY'}",
                    symbol=symbol or None,
                    currency=currency,
                    raw_id=conid or None,
                )
            )
            continue

        if not conid:
            raise FlexParseError(f"OpenPosition for '{symbol}' is missing required 'conid'")

        snapshot_date = (
            _parse_date(elem.attrib.get("reportDate"), field_name="reportDate", required=False)
            or default_snapshot_date
        )
        if snapshot_date is None:
            raise FlexParseError(
                f"OpenPosition for '{symbol}' is missing both 'reportDate' and statement 'toDate'"
            )

        category = AssetCategory(raw_category)
        underlying_conid, underlying_symbol = _resolve_underlying(
            asset_category=category,
            conid=conid,
            symbol=symbol,
            underlying_conid_raw=elem.attrib.get("underlyingConid", "").strip(),
            underlying_symbol_raw=elem.attrib.get("underlyingSymbol", "").strip(),
        )

        default_mult = Decimal("100") if category is AssetCategory.OPT else Decimal("1")
        put_call = elem.attrib.get("putCall", "").strip().upper() or None
        strike_raw = elem.attrib.get("strike", "").strip()
        strike = _parse_decimal(strike_raw, field_name="strike") if strike_raw else None
        expiry = _parse_date(elem.attrib.get("expiry"), field_name="expiry", required=False)

        positions.append(
            PositionSnapshot(
                snapshot_date=snapshot_date,
                account_id=row_account,
                asset_category=category,
                conid=conid,
                underlying_conid=underlying_conid,
                symbol=symbol,
                underlying_symbol=underlying_symbol,
                quantity=_parse_decimal(elem.attrib.get("position"), field_name="position"),
                cost_basis_money=_parse_decimal(
                    elem.attrib.get("costBasisMoney"),
                    field_name="costBasisMoney",
                    default=Decimal("0"),
                ),
                cost_basis_price=_parse_decimal(
                    elem.attrib.get("costBasisPrice"),
                    field_name="costBasisPrice",
                    default=Decimal("0"),
                ),
                mark_price=_parse_decimal(
                    elem.attrib.get("markPrice"),
                    field_name="markPrice",
                    default=Decimal("0"),
                ),
                market_value=_parse_decimal(
                    elem.attrib.get("positionValue"),
                    field_name="positionValue",
                    default=Decimal("0"),
                ),
                fifo_pnl_unrealized=_parse_decimal(
                    elem.attrib.get("fifoPnlUnrealized"),
                    field_name="fifoPnlUnrealized",
                    default=Decimal("0"),
                ),
                currency=currency,
                put_call=put_call,
                strike=strike,
                expiry=expiry,
                multiplier=_parse_decimal(
                    elem.attrib.get("multiplier"),
                    field_name="multiplier",
                    default=default_mult,
                ),
            )
        )


def _parse_trades(
    *,
    stmt: ET.Element,
    account_id: str,
    trades: list[TradeRecord],
    warnings: list[ParsedWarning],
) -> None:
    for elem in stmt.findall("./Trades/Trade"):
        level = elem.attrib.get("levelOfDetail", "").strip().upper()
        if level not in ALLOWED_TRADE_LEVELS:
            continue

        row_account = elem.attrib.get("accountId", "").strip() or account_id
        symbol = elem.attrib.get("symbol", "").strip()
        currency = elem.attrib.get("currency", "").strip().upper()
        raw_trade_id = elem.attrib.get("tradeID", "").strip()

        if currency != REQUIRED_CURRENCY:
            warnings.append(
                ParsedWarning(
                    account_id=row_account,
                    section="Trades",
                    reason=f"Skipped non-USD trade (currency={currency or 'EMPTY'})",
                    symbol=symbol or None,
                    currency=currency or None,
                    raw_id=raw_trade_id or None,
                )
            )
            continue

        raw_category = elem.attrib.get("assetCategory", "").strip().upper()
        if raw_category not in SUPPORTED_ASSET_CATEGORIES:
            warnings.append(
                ParsedWarning(
                    account_id=row_account,
                    section="Trades",
                    reason=f"Skipped unsupported assetCategory={raw_category or 'EMPTY'}",
                    symbol=symbol or None,
                    currency=currency,
                    raw_id=raw_trade_id or None,
                )
            )
            continue

        conid = elem.attrib.get("conid", "").strip()
        if not conid:
            raise FlexParseError(f"Trade for '{symbol}' is missing required 'conid'")

        category = AssetCategory(raw_category)
        underlying_conid, underlying_symbol = _resolve_underlying(
            asset_category=category,
            conid=conid,
            symbol=symbol,
            underlying_conid_raw=elem.attrib.get("underlyingConid", "").strip(),
            underlying_symbol_raw=elem.attrib.get("underlyingSymbol", "").strip(),
        )

        trade_date = _parse_date(
            elem.attrib.get("tradeDate"),
            field_name="tradeDate",
            required=True,
        )
        assert trade_date is not None
        settle_date = _parse_date(
            elem.attrib.get("settleDateTarget") or elem.attrib.get("settleDate"),
            field_name="settleDate",
            required=False,
        )
        quantity = _parse_decimal(elem.attrib.get("quantity"), field_name="quantity")
        trade_price = _parse_decimal(
            elem.attrib.get("tradePrice"),
            field_name="tradePrice",
            default=Decimal("0"),
        )
        proceeds = _parse_decimal(
            elem.attrib.get("proceeds"),
            field_name="proceeds",
            default=Decimal("0"),
        )
        ib_commission = _parse_decimal(
            elem.attrib.get("ibCommission"),
            field_name="ibCommission",
            default=Decimal("0"),
        )
        fifo_pnl_realized = _parse_decimal(
            elem.attrib.get("fifoPnlRealized"),
            field_name="fifoPnlRealized",
            default=Decimal("0"),
        )
        buy_sell = elem.attrib.get("buySell", "").strip().upper()
        open_close = elem.attrib.get("openCloseIndicator", "").strip().upper()
        notes = elem.attrib.get("notes", "").strip()
        transaction_type = elem.attrib.get("transactionType", "").strip()

        trade_id = raw_trade_id or _deterministic_id(
            "trd",
            [
                row_account,
                trade_date.isoformat(),
                conid,
                buy_sell,
                str(quantity),
                str(trade_price),
                str(ib_commission),
                str(fifo_pnl_realized),
                notes,
            ],
        )

        trades.append(
            TradeRecord(
                trade_id=trade_id,
                account_id=row_account,
                trade_date=trade_date,
                settle_date=settle_date,
                asset_category=category,
                conid=conid,
                underlying_conid=underlying_conid,
                symbol=symbol,
                underlying_symbol=underlying_symbol,
                buy_sell=buy_sell,
                open_close=open_close,
                quantity=quantity,
                trade_price=trade_price,
                proceeds=proceeds,
                ib_commission=ib_commission,
                fifo_pnl_realized=fifo_pnl_realized,
                notes=notes,
                transaction_type=transaction_type,
                currency=currency,
            )
        )


def _parse_cash_transactions(
    *,
    stmt: ET.Element,
    account_id: str,
    cash_transactions: list[CashTransactionRecord],
    warnings: list[ParsedWarning],
) -> None:
    for elem in stmt.findall("./CashTransactions/CashTransaction"):
        level = elem.attrib.get("levelOfDetail", "").strip().upper()
        if level not in ALLOWED_CASH_LEVELS:
            continue

        row_account = elem.attrib.get("accountId", "").strip() or account_id
        symbol = elem.attrib.get("symbol", "").strip()
        currency = elem.attrib.get("currency", "").strip().upper()
        raw_tx_id = elem.attrib.get("transactionID", "").strip()

        if currency != REQUIRED_CURRENCY:
            warnings.append(
                ParsedWarning(
                    account_id=row_account,
                    section="CashTransactions",
                    reason=f"Skipped non-USD cash transaction (currency={currency or 'EMPTY'})",
                    symbol=symbol or None,
                    currency=currency or None,
                    raw_id=raw_tx_id or None,
                )
            )
            continue

        report_date = _parse_date(
            elem.attrib.get("reportDate") or elem.attrib.get("dateTime"),
            field_name="reportDate",
            required=True,
        )
        assert report_date is not None

        tx_type = elem.attrib.get("type", "").strip()
        conid = elem.attrib.get("conid", "").strip() or None
        underlying_conid = elem.attrib.get("underlyingConid", "").strip() or conid
        amount = _parse_decimal(elem.attrib.get("amount"), field_name="amount")
        description = elem.attrib.get("description", "").strip()

        transaction_id = raw_tx_id or _deterministic_id(
            "cash",
            [
                row_account,
                report_date.isoformat(),
                tx_type,
                conid or "",
                symbol,
                str(amount),
                description,
            ],
        )

        cash_transactions.append(
            CashTransactionRecord(
                transaction_id=transaction_id,
                account_id=row_account,
                report_date=report_date,
                tx_type=tx_type,
                conid=conid,
                underlying_conid=underlying_conid,
                symbol=symbol,
                amount=amount,
                currency=currency,
                description=description,
            )
        )
