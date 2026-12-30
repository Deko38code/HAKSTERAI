#!/usr/bin/env python3
"""
haksterAI — @BotFather driver (token reissue + new bot creation).

Why this exists
---------------
Telegram has no HTTP API for creating a bot or reissuing its token: only
@BotFather can, and @BotFather only answers a *user* account. A bot cannot talk
to a bot. So every path to a fresh token runs through a logged-in Telegram user
session.

The two userbot sessions that used to live on this box
  /home/ghost/.hakster/telethon_session
  /home/ghost/dsterm/telethon_session
are both logged out (verified), and all 14 .env backups hold the same revoked
secret for @Haksterbotbot, so nothing on disk can be restored. This script
rebuilds the login and then does the BotFather work.

Usage (telethon is not in system python — run it through uv):

  uv run --with telethon python3 server/scripts/botfather-issue.py status
  uv run --with telethon python3 server/scripts/botfather-issue.py login --phone +15551234567
  uv run --with telethon python3 server/scripts/botfather-issue.py login --code 12345
  uv run --with telethon python3 server/scripts/botfather-issue.py login --password '2fa-password'
  uv run --with telethon python3 server/scripts/botfather-issue.py reissue --bot Haksterai
  uv run --with telethon python3 server/scripts/botfather-issue.py newbot --name "My Bot" --username MyBot

Safety
------
* The token is written to ~/.hakster/new_bot_token.txt (mode 600) and printed
  MASKED only. It is never placed in a log, a chat message, or this terminal.
* This script never edits server/.env. It prints the exact line for the owner to
  plant himself — server/.env is owner config and is read-only to agents.
* The phone login code and 2FA password are read from argv or stdin, never
  echoed back, and never written to disk.
"""

import argparse
import asyncio
import json
import os
import re
import sys

from telethon import TelegramClient
from telethon.errors import SessionPasswordNeededError

# Telegram Desktop's public API credentials (same pair the old script used).
API_ID = 2040
API_HASH = 'b18441a1ff607e10a989891a5462e627'

SESSION_FILE = os.path.expanduser('~/.hakster/telethon_session')
STATE_FILE = os.path.expanduser('~/.hakster/tg-login.json')
TOKEN_OUT = os.path.expanduser('~/.hakster/new_bot_token.txt')

TOKEN_RE = re.compile(r'\b(\d{8,10}:[A-Za-z0-9_-]{30,})\b')
BOTFATHER = '@BotFather'


def mask(token: str) -> str:
    if not token or ':' not in token:
        return '<empty>'
    bot_id, secret = token.split(':', 1)
    return f'{bot_id}:{secret[:4]}…{secret[-4:]} (len {len(secret)})'


def load_state() -> dict:
    try:
        with open(STATE_FILE, encoding='utf-8') as fh:
            return json.load(fh)
    except Exception:
        return {}


def save_state(state: dict) -> None:
    os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
    tmp = STATE_FILE + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as fh:
        json.dump(state, fh)
    os.replace(tmp, STATE_FILE)


def clear_state() -> None:
    try:
        os.unlink(STATE_FILE)
    except FileNotFoundError:
        pass


def write_token(token: str) -> None:
    os.makedirs(os.path.dirname(TOKEN_OUT), exist_ok=True)
    fd = os.open(TOKEN_OUT, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as fh:
        fh.write(token + '\n')
    os.chmod(TOKEN_OUT, 0o600)


def client() -> TelegramClient:
    return TelegramClient(SESSION_FILE, API_ID, API_HASH)


async def last_botfather_message(cli: TelegramClient, wait: float = 2.0):
    await asyncio.sleep(wait)
    msgs = await cli.get_messages(BOTFATHER, limit=1)
    return msgs[0] if msgs else None


async def send_botfather(cli: TelegramClient, text: str, wait: float = 2.0):
    await cli.send_message(BOTFATHER, text)
    return await last_botfather_message(cli, wait)


async def click_button(cli: TelegramClient, msg, match: str, wait: float = 2.0):
    """Click the first inline/keyboard button whose text matches `match`."""
    if not msg or not msg.buttons:
        return None
    flat = [btn for row in msg.buttons for btn in row]
    needle = match.strip().lower()
    exact = [b for b in flat if (b.text or '').strip().lower() == needle]
    partial = [b for b in flat if needle in (b.text or '').strip().lower()]
    target = (exact or partial or [None])[0]
    if target is None:
        return None
    await target.click()
    return await last_botfather_message(cli, wait)


# ── commands ────────────────────────────────────────────────────────────────

async def cmd_status(_args) -> int:
    cli = client()
    await cli.connect()
    try:
        if not await cli.is_user_authorized():
            print('authorized: False')
            print('next: python3 botfather-issue.py login --phone +<number>')
            return 1
        me = await cli.get_me()
        print('authorized: True')
        print(f'account: {me.first_name or ""} @{me.username or "(no username)"} id={me.id}')
        return 0
    finally:
        await cli.disconnect()


async def cmd_login(args) -> int:
    cli = client()
    await cli.connect()
    try:
        if await cli.is_user_authorized():
            me = await cli.get_me()
            print(f'already authorized as @{me.username or me.first_name} (id {me.id})')
            clear_state()
            return 0

        state = load_state()

        if args.phone:
            sent = await cli.send_code_request(args.phone)
            state['phone'] = args.phone
            state['phone_code_hash'] = sent.phone_code_hash
            save_state(state)
            print('code-requested: True')
            print('Telegram sent a login code to that account (app or SMS).')
            print('next: python3 botfather-issue.py login --code <the code>')
            return 0

        if not state.get('phone_code_hash'):
            print('error: no pending login — run `login --phone +<number>` first')
            return 2

        if args.code:
            try:
                await cli.sign_in(
                    phone=state.get('phone'),
                    code=args.code,
                    phone_code_hash=state['phone_code_hash'],
                )
            except SessionPasswordNeededError:
                state['need_password'] = True
                save_state(state)
                print('need-2fa: True')
                print('next: python3 botfather-issue.py login --password <your 2FA password>')
                return 0
            except Exception as err:  # wrong/expired code, or flood wait
                print(f'error: {type(err).__name__}: {err}')
                return 3
            clear_state()
            me = await cli.get_me()
            print(f'authorized: True  @{me.username or me.first_name} (id {me.id})')
            return 0

        if args.password:
            if not state.get('need_password'):
                print('error: Telegram did not ask for a 2FA password — run `login --code` first')
                return 2
            await cli.sign_in(password=args.password)
            clear_state()
            me = await cli.get_me()
            print(f'authorized: True  @{me.username or me.first_name} (id {me.id})')
            return 0

        print('error: pass --phone, --code or --password')
        return 2
    finally:
        await cli.disconnect()


async def _extract_token(msg) -> str:
    if not msg:
        return ''
    for blob in (msg.text or '',):
        m = TOKEN_RE.search(blob)
        if m:
            return m.group(1)
    return ''


async def cmd_reissue(args) -> int:
    """Reissue the API token of an existing bot (BotFather /mybots → API Token)."""
    cli = client()
    await cli.connect()
    try:
        if not await cli.is_user_authorized():
            print('error: not logged in — run `login --phone +<number>` first')
            return 1

        msg = await send_botfather(cli, '/mybots', 2.5)
        pick = await click_button(cli, msg, args.bot, 2.5)
        if pick is None:
            listing = (msg.text if msg else '')[:200].replace('\n', ' ')
            print(f'error: no bot button matched "{args.bot}" (buttons: '
                  f'{[b.text for row in (msg.buttons or []) for b in row] if msg else []})')
            print(f'last message: {listing}')
            return 4

        token_msg = await click_button(cli, pick, 'API Token', 2.5)
        token = await _extract_token(token_msg)

        if not token:
            # Some flows require an explicit confirm before revealing it.
            token_msg = await click_button(cli, token_msg, 'Revoke current token', 2.5) if token_msg else None
            token = await _extract_token(token_msg)

        if not token:
            print('error: BotFather did not return a token')
            print('last message: ' + ((token_msg.text if token_msg else '')[:300].replace('\n', ' ')))
            return 5

        write_token(token)
        print('token-issued: True')
        print(f'token: {mask(token)}')
        print(f'saved: {TOKEN_OUT} (mode 600)')
        print('plant it yourself — agents never write server/.env:')
        slot = args.slot
        print(f'  TELEGRAM_BOT_TOKEN_{slot}=<token from {TOKEN_OUT}>')
        return 0
    finally:
        await cli.disconnect()


async def cmd_newbot(args) -> int:
    cli = client()
    await cli.connect()
    try:
        if not await cli.is_user_authorized():
            print('error: not logged in — run `login --phone +<number>` first')
            return 1

        msg = await send_botfather(cli, '/newbot', 2.0)
        if not msg:
            print('error: BotFather did not answer /newbot')
            return 4

        msg = await send_botfather(cli, args.name, 2.0)
        if msg and 'already' in (msg.text or '').lower():
            print('note: name already taken, continuing with next step')

        msg = await send_botfather(cli, args.username, 3.0)
        token = await _extract_token(msg)

        # A rejected username answers with a hint instead of a token.
        if not token and msg:
            m = re.search(r'username[^\n.]{0,40}(invalid|taken|must)', msg.text or '', re.I)
            reason = m.group(0) if m else (msg.text or '')[:200].replace('\n', ' ')
            print(f'error: no token returned — {reason}')
            return 5

        write_token(token)
        print('token-issued: True')
        print(f'bot: @{args.username.lstrip("@")}')
        print(f'token: {mask(token)}')
        print(f'saved: {TOKEN_OUT} (mode 600)')
        print(f'plant it yourself: TELEGRAM_BOT_TOKEN_{args.slot}=<token from {TOKEN_OUT}>')
        return 0
    finally:
        await cli.disconnect()


def main() -> int:
    p = argparse.ArgumentParser(description='@BotFather driver for haksterAI')
    sub = p.add_subparsers(dest='cmd', required=True)

    sub.add_parser('status').set_defaults(fn=cmd_status)

    lp = sub.add_parser('login')
    lp.add_argument('--phone')
    lp.add_argument('--code')
    lp.add_argument('--password')
    lp.set_defaults(fn=cmd_login)

    rp = sub.add_parser('reissue')
    rp.add_argument('--bot', required=True, help='button text in /mybots, e.g. Haksterai')
    rp.add_argument('--slot', default='1')
    rp.set_defaults(fn=cmd_reissue)

    np_ = sub.add_parser('newbot')
    np_.add_argument('--name', required=True)
    np_.add_argument('--username', required=True)
    np_.add_argument('--slot', default='10')
    np_.set_defaults(fn=cmd_newbot)

    args = p.parse_args()
    return asyncio.run(args.fn(args))


if __name__ == '__main__':
    sys.exit(main())
