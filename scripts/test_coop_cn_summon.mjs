                    // The CN client requests COM partners over HTTP /summon but does not send the room's EnterComs frame.
// This verifies that /summon adds two COMs to the TCP lobby and repeated requests/reconnects don't duplicate them.
import net from "net"
import os from "os"
import path from "path"
import fs from "fs"
import { createRequire } from "module"

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "..")
const work = fs.mkdtempSync(path.join(os.tmpdir(), "coop-cn-summon-"))
process.chdir(work)
process.env.COOP_DEBUG = "0"
const require = createRequire(path.join(repo, "package.json"))
const Fastify = require("fastify")
const { pack, unpack } = require("msgpackr")
const getDatabase = require(path.join(repo, "out/data/index.js")).default
const W = require(path.join(repo, "out/data/wdfpData.js"))
const { createCoopRoom } = require(path.join(repo, "out/nya/coop.js"))
const { requestRoomComs, startCoopServer, stopCoopServer } = require(path.join(repo, "out/coop/tcp.js"))
const multiBattleQuestApi = require(path.join(repo, "out/routes/api/multiBattleQuest.js")).default

let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function openClient(port) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: "127.0.0.1", port })
        socket.setEncoding("utf8")
        let buffer = ""
        const frames = []
        const waiters = []
        socket.on("data", chunk => {
            buffer += chunk
            const parts = buffer.split("\0")
            buffer = parts.pop() ?? ""
            for (const part of parts) {
                if (!part.trim()) continue
                const frame = JSON.parse(part)
                frames.push(frame)
                for (let i = waiters.length - 1; i >= 0; i--) {
                    if (waiters[i].predicate(frame)) {
                        const [waiter] = waiters.splice(i, 1)
                        clearTimeout(waiter.timer)
                        waiter.resolve(frame)
                    }
                }
            }
        })
        socket.once("error", reject)
        socket.once("connect", () => {
            socket.removeListener("error", reject)
            const client = {
                socket,
                frames,
                send: frame => socket.write(JSON.stringify(frame) + "\0"),
                waitFor(predicate, timeout = 5000) {
                    const existing = frames.find(predicate)
                    if (existing) return Promise.resolve(existing)
                    return new Promise((resolveFrame, rejectFrame) => {
                        const waiter = { predicate, resolve: resolveFrame }
                        waiter.timer = setTimeout(() => {
                            const index = waiters.indexOf(waiter)
                            if (index >= 0) waiters.splice(index, 1)
                            rejectFrame(new Error("Timed out waiting for co-op TCP frame."))
                        }, timeout)
                        waiters.push(waiter)
                    })
                },
            }
            resolve(client)
        })
    })
}

async function enterRoom(client, roomNumber, viewerId, partyId) {
    client.send({ socklet: "cooperation_room", room_number: roomNumber, viewerId: viewerId })
    await client.waitFor(frame => Array.isArray(frame) && frame[0] === 0 && frame[2] === roomNumber)
    client.send([0, [0, {
        name: "Test player",
        viewerId,
        comId: null,
        connectionId: `${roomNumber}-${viewerId}`,
        party: {},
        rank: 1,
        degreeId: 1,
        state: [0],
    }, partyId]])
    await client.waitFor(frame => Array.isArray(frame) && frame[0] === 1 && frame[1]?.[0] === 0)
}

const comCount = frame => Array.isArray(frame) && frame[0] === 1
    && Array.isArray(frame[1]) && frame[1][0] === 1 && Array.isArray(frame[1][1])
    ? frame[1][1].filter(mate => mate?.comId !== null && mate?.comId !== undefined).length
    : 0
const isComMates = frame => comCount(frame) > 0

let app
let db
let tcp
let client
let reconnect
try {
    db = getDatabase(0)
    const now = new Date().toISOString()
    const accountId = Number(db.prepare(`INSERT INTO accounts (app_id, first_login_time, idp_alias, idp_code, idp_id, reg_time, last_login_time, status)
        VALUES ('test', ?, 'test', 'test', 'test', ?, ?, 'ok')`).run(now, now, now).lastInsertRowid)
    const playerId = W.insertDefaultPlayerSync(accountId).id
    const viewerId = 987654321
    for (const id of [111001, 111002, 111003, 111004, 111005, 111006]) W.insertDefaultPlayerCharacterSync(playerId, id)
    const setParty = db.prepare(`UPDATE players_parties
        SET character_id_1 = ?, character_id_2 = ?, character_id_3 = ?
        WHERE player_id = ? AND slot = ? AND category = 1`)
    setParty.run(111001, 111002, 111003, playerId, 1)
    setParty.run(111004, 111005, 111006, playerId, 2)
    db.prepare("INSERT INTO sessions (token, account_id, expires, type) VALUES (?, ?, ?, 2)")
        .run(String(viewerId), accountId, new Date(Date.now() + 60_000).toISOString())

    const room = createCoopRoom(viewerId, playerId, 2, 1001001, 1)
    room.cn = true
    tcp = startCoopServer(0, "127.0.0.1")
    await new Promise((resolve, reject) => {
        if (tcp.listening) return resolve()
        tcp.once("listening", resolve)
        tcp.once("error", reject)
    })
    const port = tcp.address().port
    client = await openClient(port)
    await enterRoom(client, room.roomNumber, viewerId, 1)

    app = Fastify()
    app.addHook("onSend", (request, reply, payload, done) => {
        if (reply.getHeader("content-type") === "application/x-msgpack") {
            done(null, pack(payload).toString("base64"))
        } else {
            done(null, payload)
        }
    })
    await app.register(multiBattleQuestApi, { prefix: "/latest/api/index.php/multi_battle_quest" })
    await app.ready()
    const summon = () => app.inject({
        method: "POST",
        url: "/latest/api/index.php/multi_battle_quest/summon",
        payload: { viewer_id: viewerId, room_number: room.roomNumber },
    })

    const response = await summon()
    check("CN /summon succeeds", response.statusCode === 200, { status: response.statusCode, body: response.body })
    const apiResponse = response.statusCode === 200 ? unpack(Buffer.from(response.body, "base64")) : null
    check("summon reply contains two partner teams", apiResponse?.data?.mate1?.party && apiResponse?.data?.mate2?.party, apiResponse?.data)
    check("summon places the host and two COMs in the room", room.mates.length === 3 && room.mates.filter(m => m.comId).length === 2, room.mates.map(m => m.comId))
    check("both COMs have playable parties", room.mates.filter(m => m.comId).every(m => m.party.characters.some(slot => slot[0] === 0)), room.mates.map(m => m.party.characters))

    client.send([0, [11]]) // CN EnterComs; duplicate of the HTTP summon trigger.
    await summon()
    const lobbyUpdate = await client.waitFor(isComMates)
    check("TCP lobby update contains host and two COMs", lobbyUpdate[1][1].length === 3 && comCount(lobbyUpdate) === 2, lobbyUpdate[1][1].map(mate => mate.comId))
    await delay(100)
    check("repeated summon/opcode broadcasts COMs only once", client.frames.filter(isComMates).length === 1, client.frames.filter(isComMates).length)

    const closed = new Promise(resolve => client.socket.once("close", resolve))
    client.socket.destroy()
    await closed
    reconnect = await openClient(port)
    await enterRoom(reconnect, room.roomNumber, viewerId, 1)
    const reconnectLobbyUpdate = await reconnect.waitFor(isComMates)
    requestRoomComs(room.roomNumber)
    await delay(100)
    check("reconnect lobby update retains exactly two COMs", reconnectLobbyUpdate[1][1].length === 3 && comCount(reconnectLobbyUpdate) === 2
        && reconnect.frames.filter(isComMates).length === 1, reconnectLobbyUpdate[1][1].map(mate => mate.comId))
} catch (error) {
    console.error(error)
    failures++
} finally {
    client?.socket.destroy()
    reconnect?.socket.destroy()
    try { await app?.close() } catch { }
    try { await stopCoopServer() } catch { }
    try { getDatabase(0).close() } catch { }
    process.chdir(os.tmpdir())
    try { fs.rmSync(work, { recursive: true, force: true }) } catch (error) { console.log(`temp folder left: ${work} (${error.code})`) }
}

console.log(failures === 0 ? "All CN co-op summon tests passed." : `${failures} CN co-op summon test(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
