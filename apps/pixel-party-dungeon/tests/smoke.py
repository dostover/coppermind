"""Headless smoke tests for Pixel Party Dungeon.

Runs index.html in Chrome via Playwright and checks the main systems. Outside a
Claude viewer the game uses its ready-made stories and browser-only saves.

    python3 apps/pixel-party-dungeon/tests/smoke.py
    CHROME=/path/to/chrome python3 apps/pixel-party-dungeon/tests/smoke.py
"""
import asyncio
import os
import pathlib
import sys

from playwright.async_api import async_playwright

GAME = pathlib.Path(__file__).resolve().parent.parent / "index.html"
FAILS = []


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f"  ({detail})" if detail else ""))
    if not ok:
        FAILS.append(name)


async def new_game(browser, players=2, classes=None):
    pg = await browser.new_page(viewport={"width": 1280, "height": 760})
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    await pg.goto(GAME.as_uri())
    await pg.wait_for_timeout(500)
    for _ in range(players - 1):
        await pg.click(".add")
    for i, c in enumerate(classes or []):
        await pg.click(f'.card:nth-child({i + 1}) [data-cls="{c}"]')
    await pg.click("#startBtn")
    await pg.wait_for_timeout(400)
    await pg.click("#begin")
    await pg.wait_for_timeout(500)
    return pg, errors


async def play_battle(pg, max_steps=160):
    """Press Act for whoever's turn it is; end the turn when nothing is in reach."""
    keys = {"kb1": ("KeyE", "KeyF"), "kb2": ("Period", "Semicolon")}
    idle = 0
    for _ in range(max_steps):
        st = await pg.evaluate("""() => { const C = window.__PPD.combat; if (!C) return null;
            return { phase: C.phase, isP: !!(C.actor && !C.actor.isEnemy), ctrl: C.actor && C.actor.ctrl,
              prompt: !!(D.cur && D.cur.phase === 'prompt'), pc: D.cur && D.cur.actor && D.cur.actor.ctrl,
              ok: C.opts && C.opts[C.sel] && C.opts[C.sel].ok && C.opts[C.sel].id } }""")
        if not st:
            return True
        if st["prompt"] and st["pc"] not in keys:  # controller players: click the die
            await pg.evaluate("() => { D.cur.clicked = true; }")
        elif st["prompt"]:
            await pg.keyboard.press(keys.get(st["pc"], keys["kb1"])[0])
        elif st["phase"] == "pturn" and st["isP"] and st["ctrl"] not in keys:
            idle = 0 if st["ok"] and st["ok"] not in ("end", "run") else idle + 1
            if idle > 12:
                await pg.evaluate("() => fleeCombat()")
                await pg.wait_for_timeout(1700)
                continue
            await pg.evaluate("""() => { const C = window.__PPD.combat, p = C.actor; const o = C.opts && (C.opts.find(o => o.ok && o.id !== 'end' && o.id !== 'run') || C.opts.find(o => o.id === 'end'));
                if (o) doAction(p, o); }""")
        elif st["phase"] == "pturn" and st["isP"]:
            k = keys.get(st["ctrl"], keys["kb1"])
            idle = 0 if st["ok"] and st["ok"] not in ("end", "run") else idle + 1
            if idle > 12:  # a foe was knocked somewhere nobody can reach: run away, as a player would
                await pg.evaluate("() => fleeCombat()")
                await pg.wait_for_timeout(1700)
                continue
            await pg.keyboard.press(k[0] if st["ok"] and st["ok"] not in ("end", "run") else k[1])
        await pg.wait_for_timeout(250)
    return False


async def main():
    async with async_playwright() as p:
        kw = {"args": ["--no-sandbox"]}
        if os.environ.get("CHROME"):
            kw["executable_path"] = os.environ["CHROME"]
        b = await p.chromium.launch(**kw)

        # Level generation, battle, gear
        pg, errors = await new_game(b)
        bad = await pg.evaluate("""() => { let bad = 0; for (let i = 0; i < 300; i++) { const L = genLevel(1 + (i % 3));
            if (!L.door || !L.entrance || isSolid(L.map[L.door.ty * MW + L.door.tx]) || isSolid(L.map[L.entrance.ty * MW + L.entrance.tx])) bad++; }
            startLevel(1, false); return bad; }""")
        check("300 generated levels have a clear entrance and exit", bad == 0, f"{bad} bad")

        sz = await pg.evaluate("""() => { const G = window.__PPD; const out = [];
            for (let n = 1; n <= G.maxLevel; n++) { let ok = true; const L = genLevel(n);
              for (let i = 0; i < 40; i++) { const M = genLevel(n);
                if (!M.guardChest || M.guardChest.guards.length < 2 || M.npcs.length < 2 || M.secretRooms.length < 1) ok = false;
                if (M.objects.filter(o => o.secret).length < 1) ok = false; }
              out.push({ rooms: L.cols * L.rows, npcs: L.npcs.length, ok }); }
            startLevel(1, false); return out; }""")
        rooms = [z["rooms"] for z in sz]
        check("levels grow as you go, each with talks, a secret room and guarded treasure",
              rooms == sorted(rooms) and rooms[0] > 16 and rooms[-1] > rooms[0] and all(z["ok"] for z in sz), str(sz))

        r = await pg.evaluate("""() => { const G = window.__PPD; const L = G.L; const k = [...L.secretWalls][0];
            const npc = L.npcs.find(m => m.def); return { wall: L.map[k] === CRACK, solid: isSolid(L.map[k]), helper: !!(npc && npc.def.choices.length === 2) }; }""")
        check("secret rooms are sealed by cracked walls and helpers can talk", r["wall"] and r["solid"] and r["helper"], str(r))

        await pg.evaluate("""() => { const G = window.__PPD, p = G.players[0]; G.enemies.forEach(e => e.alive = false);
            G.enemies.push(mkEnemy('goblin', p.x + 20, p.y + p.h, 1), mkEnemy('slime', p.x + 40, p.y + p.h, 1));
            startCombat(G.enemies[G.enemies.length - 2], true, p); }""")
        check("a full battle ends", await play_battle(pg))

        r = await pg.evaluate("""() => { const p = window.__PPD.players[0]; const ac = p.ac;
            giveItem(p, makeItem('shield', 3, 'guard')); const idx = 4 + p.bag.length - 1; gearAct(p, idx);
            return { before: ac, after: p.ac, offhand: p.gear.offhand.name }; }""")
        check("equipping a magic shield raises AC", r["after"] > r["before"], str(r))

        # Run away, joining rules, falls, wipe chests
        r = await pg.evaluate("""() => { const G = window.__PPD, p = G.players[0]; G.enemies.forEach(e => e.alive = false);
            const a = mkEnemy('goblin', p.x + 20, p.y + p.h, 1); G.enemies.push(a); startCombat(a, false, null);
            const n = G.combat.order.filter(c => c.isEnemy).length; fleeCombat(); return { n, calm: a.calm }; }""")
        check("Run away calms the enemies", r["calm"] == 8, str(r))
        await pg.wait_for_timeout(1700)

        falls = await pg.evaluate("""async () => { const G = window.__PPD, p = G.players[0]; G.enemies.forEach(e => e.alive = false);
            const out = {}, tx = 20, floor = 30;
            for (const h of [8, 10, 14]) {
              for (let y = 1; y < floor; y++) { G.L.map[y * MW + tx] = E; G.L.rope[y * MW + tx] = 0; }
              G.L.map[floor * MW + tx] = ROCK; p.hp = p.maxHp; p.x = tx * T + 3; p.y = (floor - h) * T - p.h; p.vx = p.vy = 0; p.peakY = p.y; p.wasAir = true;
              G.players.forEach(q => { if (q !== p) { q.x = p.x; q.y = p.y; q.peakY = q.y; } });
              await new Promise(r => setTimeout(r, 1600)); out[h] = p.maxHp - p.hp; }
            return out; }""")
        check("one-room drops are free, big falls hurt", falls == {"8": 0, "10": 1, "14": 2}, str(falls))

        r = await pg.evaluate("""() => { const G = window.__PPD, p = G.players[0]; giveItem(p, makeItem('ring', 2, 'spring', 'might')); restartLevel();
            return G.objects.filter(o => o.seed && o.seed.lost).map(o => o.seed.item.name).sort(); }""")
        check("gear found before a wipe waits in chests", r == ["Springy Ring of Might", "Steadfast Shield"], str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD, p = G.players[0], c = G.L.guardChest; G.enemies.forEach(e => { if (!e.guard) e.alive = false; });
            c.x = p.x; c.y = p.y + p.h - c.h; const g0 = p.gold; openChest(c, p); const locked = !c.open;
            c.guards.forEach(e => e.alive = false); openChest(c, p); return { locked, opened: c.open, gold: p.gold - g0 }; }""")
        check("guarded treasure opens only after its guards poof", r["locked"] and r["opened"] and r["gold"] == 10, str(r))


        # Camp: rarity lock, pooled map for a chosen player, ready check
        await pg.evaluate("() => { const G = window.__PPD; G.players[0].gold = 100; G.players[1].gold = 100; completeLevel(); }")
        await pg.wait_for_timeout(300)
        locked = await pg.evaluate("() => [...document.querySelectorAll('.rb')].filter(b => b.disabled).length")
        check("Legendary is locked after level 1", locked == 1, f"{locked} locked")
        await pg.click('[data-buyer="party"]')
        await pg.click('[data-for="1"]')
        await pg.click('[data-r="3"]')
        await pg.click("#split")
        await pg.click("#buyMap")
        await pg.wait_for_timeout(200)
        seed = await pg.evaluate("() => window.__PPD.seeds.filter(s => !s.lost).map(s => [s.owner, !!s.pooled])")
        check("a pooled map goes to the chosen player", seed == [[1, True]], str(seed))
        await pg.keyboard.press("KeyE")
        await pg.wait_for_timeout(200)
        mode1 = await pg.evaluate("() => window.__PPD.mode")
        await pg.keyboard.press("Period")
        await pg.wait_for_timeout(600)
        mode2 = await pg.evaluate("() => [window.__PPD.mode, window.__PPD.levelNum]")
        check("the next level waits until everyone is ready", mode1 == "summary" and mode2 == ["play", 2], f"{mode1} -> {mode2}")

        # Save and load
        await pg.wait_for_timeout(500)
        before = await pg.evaluate("() => window.__PPD.players.map(p => [p.lvl, p.gold, p.gear.offhand && p.gear.offhand.name])")
        await pg.evaluate("() => backToLobby()")
        await pg.wait_for_timeout(800)
        await pg.click("[data-load]")
        await pg.wait_for_timeout(800)
        after = await pg.evaluate("() => window.__PPD.players.map(p => [p.lvl, p.snap.gold, p.gear.offhand && p.gear.offhand.name])")
        check("a saved adventure loads back exactly", before == after, f"{before} vs {after}")

        check("no page errors", not errors, "; ".join(errors[:3]))

        # The four new classes: Ranger, Beastcaller (fox), Songweaver, Brawler
        pg, errors = await new_game(b, 4, ["ranger", "beast", "song", "brawl"])
        r = await pg.evaluate("""() => { const G = window.__PPD; return { n: CLASS_KEYS.length, party: G.players.map(p => [p.cls, p.maxHp, p.ac]),
            pets: G.pets.map(f => [f.owner.cls, f.hp, f.state]) }; }""")
        check("8 classes; the new ones start with the spec's HP (+ Heart) and AC",
              r["n"] == 8 and r["party"] == [["ranger", 11, 13], ["beast", 13, 12], ["song", 13, 12], ["brawl", 12, 14]] and r["pets"] == [["beast", 6, "ok"]], str(r))

        r = await pg.evaluate("""() => { let perch = 0, vault = 0; for (let i = 0; i < 60; i++) { const L = genLevel(1 + (i % 3)); if (L.perch) perch++; if (L.vault) vault++; }
            const G = window.__PPD; const keep = G.players; G.players = keep.filter(p => p.cls !== 'song'); let noSongVault = 0;
            for (let i = 0; i < 20; i++) if (genLevel(1).vault) noSongVault++; G.players = keep; startLevel(1, false); return { perch, vault, noSongVault }; }""")
        check("levels get a bonus perch, and a music vault only with a Songweaver", r["perch"] >= 50 and r["vault"] >= 50 and r["noSongVault"] == 0, str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD, L = G.L; G.enemies.forEach(e => e.alive = false); if (!L.perch) return 'no perch';
            const p = G.players[0], tx = L.perch.tx, ty = L.perch.ty; let fy = ty + 1; while (fy < MH && !isSolid(tileAt(tx, fy + 1))) fy++;
            p.x = tx * T + 3; p.y = (fy + 1) * T - p.h; p.vx = p.vy = 0; G.players.forEach(q => { if (q !== p) { q.x = p.x; q.y = p.y; } });
            const g = grappleSpot(p); return g ? { ok: Math.floor((g.y + p.h) / T) <= ty + 1, from: fy, to: Math.floor((g.y + p.h) / T) } : 'no hook spot'; }""")
        check("the Ranger's grappling hook reaches the perch", isinstance(r, dict) and r["ok"], str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD, L = G.L, p = G.players[2]; if (!L.vault) return 'no vault';
            p.x = L.vault.tx * T + 3 + 2 * T; p.y = L.vault.ty * T + T - p.h; const before = tileAt(L.vault.tx, L.vault.ty - 1) === GATE; p.trickCd = 0; classTrick(p);
            return { before, after: tileAt(L.vault.tx, L.vault.ty - 1) === GATE, side: tileAt(L.vault.tx + 1, L.vault.ty) === GATE }; }""")
        check("the Songweaver's tune opens the music vault", r == {"before": True, "after": False, "side": False}, str(r))

        r = await pg.evaluate("""async () => { const G = window.__PPD, p = G.players[3], tx = 30, top = 4, floor = 20; G.enemies.forEach(e => e.alive = false);
            for (let y = top; y < floor; y++) { G.L.map[y * MW + tx] = E; G.L.map[y * MW + tx - 1] = ROCK; G.L.map[y * MW + tx + 1] = E; G.L.rope[y * MW + tx] = 0; }
            G.L.map[floor * MW + tx] = ROCK; p.x = tx * T + 1; p.y = 12 * T; p.vx = -30; p.vy = 40; p.onGround = false;
            p.in = { ...BLANK, left: true, jump: true }; p.pr = { jump: true }; updatePlayer(p, 1 / 60, true, true); return { vy: p.vy, vx: p.vx }; }""")
        check("the Brawler wall-jumps off a wall", r["vy"] < -200 and r["vx"] > 0, str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD, f = G.pets[0], o = f.owner; G.enemies.forEach(e => e.alive = false);
            const g = mkObj('gold', 0, 0); g.x = o.x + 3 * T; g.y = o.y + o.h - g.h; g.val = 7; G.objects.push(g); o.trickCd = 0; classTrick(o);
            return { fetching: !!f.fetch }; }""")
        await pg.wait_for_timeout(1500)
        r2 = await pg.evaluate("() => { const f = window.__PPD.pets[0]; return { fetching: !!f.fetch, gold: f.owner.gold }; }")
        check("the fox fetches gold for its Beastcaller", r["fetching"] and not r2["fetching"] and r2["gold"] >= 7, f"{r} {r2}")

        r = await pg.evaluate("""() => { const G = window.__PPD, p = G.players[1], f = G.pets[0]; G.enemies.forEach(e => e.alive = false);
            const a = mkEnemy('goblin', p.x + 20, p.y + p.h, 1); G.enemies.push(a); startCombat(a, false, null);
            const inOrder = G.combat.order.includes(f); return { inOrder }; }""")
        check("the fox takes its own turn in battle", r["inOrder"], str(r))
        check("a battle with the four new classes and the fox ends", await play_battle(pg, 220))

        r = await pg.evaluate("""() => { const G = window.__PPD, [ra, be, so, br] = G.players, f = G.pets[0]; G.enemies.forEach(e => e.alive = false);
            const a = mkEnemy('goblin', ra.x + 20, ra.y + ra.h, 1); a.hp = a.maxHp = 99; G.enemies.push(a); startCombat(a, false, null); const C = G.combat;
            const out = {};
            // Hype Song: +2 to hit for nearby friends, the fox included
            G.players.forEach(q => { q.x = so.x; q.y = so.y; }); f.x = so.x; f.y = so.y + so.h - f.h;
            C.actor = so; C.acted = false; so.cd = 0; doAction(so, combatOptions(so).find(o => o.id === 'ability'));
            out.hype = [ra.hype, f.hype, so.hype];
            // Fluff Shield: the next hit is blocked
            be.ward = true; const hp = be.hp; enemyAttack(a, be); return new Promise(res => setTimeout(() => {
              // force a hit by retrying until the ward is used
              out.ward = !be.ward || be.hp === hp;
              // Pin Shot: a pinned foe can't move on its turn
              a.pinned = true; C.idx = C.order.indexOf(a) - 1; C.round = 2; D.q = []; D.cur = null; nextTurn(); out.pinMove = C.moveLeft; out.pinnedLeft = a.pinned;
              res(out); }, 50)); }""")
        check("Hype Song buffs friends and the fox", r["hype"][0] == 2 and r["hype"][1] == 2, str(r))
        check("Pin Shot stops a foe moving on its turn", r["pinMove"] == 0 and r["pinnedLeft"] is False, str(r))
        await pg.evaluate("() => fleeCombat()")
        await pg.wait_for_timeout(1700)

        r = await pg.evaluate("""() => { const G = window.__PPD, be = G.players[1], a = mkEnemy('goblin', be.x + 20, be.y + be.h, 1); G.enemies.forEach(e => e.alive = false); G.enemies.push(a);
            be.ward = true; const hp = be.hp; G.combat = { order: [a, be], idx: 0, round: 1, phase: 'eacting', actor: a, moveLeft: 0, acted: false, sel: 0, timer: 0 };
            D.q = []; D.cur = null; a.atk = 99; enemyAttack(a, be); return { hp }; }""")
        await pg.wait_for_timeout(5000)
        r2 = await pg.evaluate("() => { const be = window.__PPD.players[1]; return { hp: be.hp, ward: be.ward }; }")
        check("Fluff Shield blocks the next hit", r2["hp"] == r["hp"] and r2["ward"] is False, f"{r} {r2}")
        await pg.evaluate("() => { window.__PPD.combat = null; }")

        r = await pg.evaluate("""() => { const G = window.__PPD, f = G.pets[0], a = mkEnemy('goblin', f.x + 20, f.y + f.h, 1); G.enemies.forEach(e => e.alive = false); G.enemies.push(a);
            startCombat(a, false, null); damagePlayerCombat(f, 99); const down = f.state; f.saves = { s: 0, f: 2 }; D.q = []; D.cur = null;
            G.combat.actor = f; deathSave(f); const d = D.q[0] || D.cur; return { down, label: d && d.label }; }""")
        check("a downed fox rolls death saves like a player", r["down"] == "down" and "death save" in (r["label"] or ""), str(r))
        r = await pg.evaluate("""() => { const G = window.__PPD, f = G.pets[0]; f.state = 'ko'; G.combat = null; startLevel(1, false); return [G.pets[0].state, G.pets[0].hp === G.pets[0].maxHp]; }""")
        check("a fox that poofs home comes back at the next level start", r == ["ok", True], str(r))
        check("no page errors (new classes)", not errors, "; ".join(errors[:3]))

        # Level design: varied paths, shortcuts, set pieces, biome rules, Lanternkeeper hidden paths
        pg, errors = await new_game(b, 4)
        r = await pg.evaluate("""() => { window.__PPD.setPool = null; let side = 0, shortcut = 0, bad = 0, sets = {}, setOk = 0, n = 300;
            for (let i = 0; i < n; i++) { const L = genLevel(1 + (i % 3)); if (L.sideExit) side++; if (L.shortcut) shortcut++;
              const dr = Math.floor((L.door.ty - 1) / RH); if (dr !== L.exitRow) bad++;
              if (L.setPiece) { sets[L.setPiece.kind] = (sets[L.setPiece.kind] || 0) + 1; const ox = 1 + L.setPiece.rx * RW, oy = 1 + L.setPiece.ry * RH;
                let clear = true; for (let x = 0; x < RW; x++) if (isSolid(L.map[(oy + 6) * MW + ox + x])) clear = false; if (clear) setOk++; } }
            startLevel(1, false); return { side, shortcut, bad, sets, setOk, n }; }""")
        check("about half the levels exit partway down, with the door in the exit row", 90 < r["side"] < 210 and r["bad"] == 0, str(r))
        check("nearly every level has a shortcut drop", r["shortcut"] >= 270, str(r))
        check("every level has a set piece, all four kinds show up, and none blocks the walkway",
              sum(r["sets"].values()) == r["n"] and len(r["sets"]) == 4 and r["setOk"] == r["n"], str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD; G.setPool = ['dark', 'grotto', 'powder', 'camp']; const out = [];
            for (let n = 1; n <= 3; n++) out.push(genLevel(n).setPiece.kind); return out; }""")
        check("set pieces follow the campaign's order (falling back to the camp)", all(k in (w, "camp") for k, w in zip(r, ["dark", "grotto", "powder"])), str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD; let camp = null, dark = null;
            for (let i = 0; i < 80 && !(camp && dark); i++) { G.setPool = [i % 2 ? 'camp' : 'dark']; const L = genLevel(1);
              if (L.setPiece.kind === 'camp' && !camp) camp = L.campChest ? L.campChest.guards.length : 0;
              if (L.setPiece.kind === 'dark' && !dark) dark = L.hidden.filter(k => { const tx = k % MW, ty = Math.floor(k / MW); return Math.floor((tx - 1) / RW) === L.setPiece.rx && Math.floor((ty - 1) / RH) === L.setPiece.ry; }).length; }
            G.setPool = null; return { camp, dark }; }""")
        check("the Goblin Camp has a guarded chest and the Dark Hollow has hidden ledges", r["camp"] >= 3 and r["dark"] == 4, str(r))

        r = await pg.evaluate("""async () => { const G = window.__PPD; G.setPool = ['powder']; startLevel(1, false); G.enemies.forEach(e => e.alive = false);
            const sp = G.L.setPiece, p = G.players[0]; const before = sp.seen; const sp0 = floorSpotOf(sp);
            G.players.forEach(q => { q.x = sp0.x; q.y = sp0.y; q.vx = q.vy = 0; }); await new Promise(r => setTimeout(r, 400));
            return { before, after: sp.seen, banner: document.querySelector('#b1').textContent }; }""".replace("floorSpotOf(sp)", "(() => { const ox = 1 + sp.rx * RW, oy = 1 + sp.ry * RH; return { x: (ox + 1) * T + 3, y: (oy + 7) * T - 14 }; })()"))
        check("entering a set piece shows its name", r["before"] is False and r["after"] is True and r["banner"] == "The Powder Room", str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD, L = G.L, p = G.players[0], lan = G.players[3]; G.enemies.forEach(e => e.alive = false);
            L.hidden = []; const tx = 20, ty = 10; L.map[ty * MW + tx] = E; L.hidden.push(ty * MW + tx);
            G.players.forEach(q => { q.x = 2 * T; q.y = 2 * T; }); p.x = tx * T; p.y = (ty + 2) * T; updateLevelFeatures(1 / 60); const notLantern = L.map[ty * MW + tx];
            lan.x = tx * T; lan.y = (ty + 2) * T; updateLevelFeatures(1 / 60); return { lantern: lan.cls, notLantern, after: L.map[ty * MW + tx] === PLAT, left: L.hidden.length }; }""")
        check("only a Lanternkeeper's light reveals a hidden ledge", r["lantern"] == "lantern" and r["notLantern"] == 0 and r["after"] and r["left"] == 0, str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD, L = G.L, p = G.players[0]; let shrooms = 0;
            for (let i = 0; i < 20; i++) shrooms += genLevel(1).decor.filter(d => d.kind === 'shroom').length;
            const m = L.decor.find(d => d.kind === 'shroom'); if (!m) return { shrooms, vy: 'none here' };
            p.x = m.tx * T + 3; p.y = (m.ty + 1) * T - p.h; p.vx = 0; p.vy = 10; p.in = BLANK; p.pr = {}; updatePlayer(p, 1 / 60, true, true); return { shrooms, vy: p.vy }; }""")
        check("Mossy Mines have bouncy mushrooms that launch you", r["shrooms"] >= 20 and isinstance(r["vy"], (int, float)) and r["vy"] < -400, str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD; startLevel(3, false); const L = G.L, p = G.players[0]; G.enemies.forEach(e => e.alive = false);
            const c = L.decor.find(d => d.kind === 'crystal' && L.map[d.ty * MW + d.tx] === E); if (!c) return 'no crystal';
            const before = !!c.lit; p.x = c.tx * T + 3; p.y = c.ty * T + 2; updateLevelFeatures(1 / 60);
            const pr = { kind: 'spark', x: c.tx * T + 8, y: c.ty * T + 10, vx: 200, vy: 0, life: 1 }; G.projectiles.push(pr); updateLevelFeatures(1 / 60);
            return { biome: L.biome, before, lit: c.lit, bounced: pr.vx < 0 }; }""")
        check("Crystal Caverns crystals glow when touched and bounce sparks", r == {"biome": "crystal", "before": False, "lit": True, "bounced": True}, str(r))

        r = await pg.evaluate("""() => { const G = window.__PPD; G.setPool = ['grotto', 'camp', 'dark', 'powder']; G.campaignId = G.campaignId || 'ctest';
            const s = serializeCampaign(1, false); return JSON.parse(s.json).setPool; }""")
        check("a save remembers the campaign's set-piece order", r == ["grotto", "camp", "dark", "powder"], str(r))
        check("no page errors (level design)", not errors, "; ".join(errors[:3]))
        await b.close()

    print(f"\n{len(FAILS)} failed" if FAILS else "\nAll checks passed")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    asyncio.run(main())
