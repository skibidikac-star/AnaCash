
const $ = id => document.getElementById(id);

let localStream = null;
let cameraStream = null;
let socket = null;
let muted = false;
let cameraOn = false;

const peers = new Map();
const audioEls = new Map();
const videoEls = new Map();
const names = new Map();

const rtcConfig = {
    iceServers: [
        { urls: "stun:stun.l.google.com:19302" }
    ]
};

function setStatus(message) {
    $("status").textContent = message;
}

function send(data) {
    if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(data));
    }
}

function updateCount() {
    $("count").textContent = String(peers.size + (localStream ? 1 : 0));
}

function addParticipant(id) {
    let card = $("participant-" + id);
    if (card) return card;

    card = document.createElement("div");
    card.className = "participant";
    card.id = "participant-" + id;

    const info = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = names.get(id) || "Uczestnik";
    const state = document.createElement("small");
    state.textContent = "Połączony";
    info.append(name, state);

    const volume = document.createElement("input");
    volume.type = "range";
    volume.min = "0";
    volume.max = "2";
    volume.step = "0.05";
    volume.value = "1";
    volume.title = "Głośność rozmówcy";

    volume.addEventListener("input", () => {
        const audio = audioEls.get(id);
        if (audio) audio.volume = Number(volume.value);
    });

    card.append(info, volume);
    $("participants").append(card);

    updateCount();
    return card;
}

function removePeer(id) {
    peers.get(id)?.close();
    peers.delete(id);

    audioEls.get(id)?.remove();
    audioEls.delete(id);

    const video = videoEls.get(id);
    if (video) video.remove();
    videoEls.delete(id);

    $("participant-" + id)?.remove();

    updateCount();
}

async function makePeer(id) {
    if (peers.has(id)) return peers.get(id);

    const pc = new RTCPeerConnection(rtcConfig);

    peers.set(id, pc);
    names.set(id, "Uczestnik " + id);

    if (localStream) {
        localStream.getAudioTracks().forEach(track => {
            pc.addTrack(track, localStream);
        });
    }

    // Transceiver pozwala uruchomić kamerę później bez dodawania
    // kolejnego kanału wideo do już zestawionego połączenia.
    const videoTransceiver = pc.addTransceiver("video", {
        direction: "sendrecv"
    });

    pc._voxVideoSender = videoTransceiver.sender;

    pc.onicecandidate = event => {
        if (event.candidate) {
            send({
                type: "ice",
                target: id,
                candidate: event.candidate
            });
        }
    };

    pc.ontrack = event => {
        const stream = event.streams[0];

        if (event.track.kind === "audio") {
            let audio = audioEls.get(id);

            if (!audio) {
                audio = document.createElement("audio");
                audio.autoplay = true;
                audio.playsInline = true;

                document.body.append(audio);
                audioEls.set(id, audio);
                addParticipant(id);
            }

            audio.srcObject = stream;
            audio.play().catch(() => {
                setStatus("Kliknij stronę, aby włączyć odtwarzanie dźwięku.");
            });
        }

        if (event.track.kind === "video") {
            const card = addParticipant(id);

            let video = videoEls.get(id);

            if (!video) {
                video = document.createElement("video");
                video.autoplay = true;
                video.playsInline = true;

                video.style.cssText =
                    "grid-column:1/-1;width:100%;max-height:180px;border-radius:8px;";

                card.append(video);
                videoEls.set(id, video);
            }

            video.srcObject = stream;
        }
    };

    pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") {
            setStatus("Problem z połączeniem z uczestnikiem.");
        }
    };

    return pc;
}

async function createOffer(id) {
    const pc = await makePeer(id);

    const offer = await pc.createOffer();

    await pc.setLocalDescription(offer);

    send({
        type: "offer",
        target: id,
        sdp: pc.localDescription
    });
}

async function joinRoom() {
    try {
        const room = $("room").value.trim();
        const nickname = $("nickname").value.trim() || "Guest";

        if (!/^[a-zA-Z0-9_-]{1,32}$/.test(room)) {
            throw new Error("Nieprawidłowa nazwa pokoju.");
        }

        setStatus("Proszę o dostęp do mikrofonu...");

        localStream = await navigator.mediaDevices.getUserMedia({
            audio: {
                echoCancellation: true,
                noiseSuppression: true
            },
            video: false
        });

        const scheme =
            location.protocol === "https:" ? "wss" : "ws";

        socket = new WebSocket(
            `${scheme}://${location.host}/ws/voice/${encodeURIComponent(room)}`
        );

        socket.onopen = () => {
            send({
                type: "join",
                nickname
            });
        };

        socket.onmessage = async event => {
            const message = JSON.parse(event.data);

            if (message.type === "welcome") {
                $("join").disabled = true;
                $("mute").disabled = false;
                $("camera").disabled = false;
                $("leave").disabled = false;

                setStatus("Połączono z pokojem: " + room);

                updateCount();

                // Nowy uczestnik inicjuje połączenia.
                for (const id of message.peers || []) {
                    await createOffer(id);
                }
            }

            if (message.type === "peer-joined") {
                // Nowy uczestnik sam wysyła ofertę.
                // Nie tworzymy drugiej oferty, aby uniknąć kolizji.
            }

            if (message.type === "offer") {
                const pc = await makePeer(message.peerId);

                await pc.setRemoteDescription(message.sdp);

                const answer = await pc.createAnswer();

                await pc.setLocalDescription(answer);

                send({
                    type: "answer",
                    target: message.peerId,
                    sdp: pc.localDescription
                });
            }

            if (message.type === "answer") {
                const pc = peers.get(message.peerId);

                if (pc) {
                    await pc.setRemoteDescription(message.sdp);
                }
            }

            if (message.type === "ice") {
                const pc = peers.get(message.peerId);

                if (pc && message.candidate) {
                    try {
                        await pc.addIceCandidate(message.candidate);
                    } catch (error) {
                        console.warn("ICE error:", error);
                    }
                }
            }

            if (message.type === "peer-left") {
                removePeer(message.peerId);
            }
        };

        socket.onerror = () => {
            setStatus("Błąd połączenia z serwerem.");
        };

        socket.onclose = () => {
            if (localStream) {
                setStatus("Połączenie z serwerem zostało zamknięte.");
            }
        };

    } catch (error) {
        setStatus("Błąd: " + error.message);
        await leaveRoom();
    }
}

function toggleMute() {
    if (!localStream) return;

    muted = !muted;

    localStream.getAudioTracks().forEach(track => {
        track.enabled = !muted;
    });

    $("mute").textContent = muted
        ? "Włącz mikrofon"
        : "Wycisz mikrofon";

    setStatus(
        muted
            ? "Mikrofon wyciszony — inni Cię nie słyszą."
            : "Mikrofon aktywny."
    );
}

async function toggleCamera() {
    if (!localStream) return;

    if (!cameraOn) {
        try {
            cameraStream = await navigator.mediaDevices.getUserMedia({
                video: true,
                audio: false
            });

            const track = cameraStream.getVideoTracks()[0];

            for (const pc of peers.values()) {
                await pc._voxVideoSender.replaceTrack(track);
            }

            $("localVideo").srcObject = cameraStream;

            $("cameraLabel").textContent = "Kamera włączona";
            $("camera").textContent = "Wyłącz kamerę";

            cameraOn = true;

        } catch (error) {
            setStatus("Nie udało się uruchomić kamery: " + error.message);
        }

    } else {
        for (const pc of peers.values()) {
            await pc._voxVideoSender.replaceTrack(null);
        }

        cameraStream?.getTracks().forEach(track => track.stop());
        cameraStream = null;

        $("localVideo").srcObject = null;

        $("cameraLabel").textContent = "Kamera wyłączona";
        $("camera").textContent = "Włącz kamerę";

        cameraOn = false;
    }
}

async function leaveRoom() {
    for (const id of [...peers.keys()]) {
        removePeer(id);
    }

    if (socket) {
        socket.onclose = null;
        socket.close();
        socket = null;
    }

    cameraStream?.getTracks().forEach(track => track.stop());
    cameraStream = null;

    localStream?.getTracks().forEach(track => track.stop());
    localStream = null;

    $("localVideo").srcObject = null;

    $("cameraLabel").textContent = "Kamera wyłączona";

    $("join").disabled = false;
    $("mute").disabled = true;
    $("camera").disabled = true;
    $("leave").disabled = true;

    $("mute").textContent = "Wycisz mikrofon";
    $("camera").textContent = "Włącz kamerę";

    $("participants").innerHTML =
        '<p class="empty">Po dołączeniu zobaczysz tu rozmówców.</p>';

    $("count").textContent = "0";

    muted = false;
    cameraOn = false;

    setStatus("Rozłączono.");
}

$("join").addEventListener("click", joinRoom);
$("mute").addEventListener("click", toggleMute);
$("camera").addEventListener("click", toggleCamera);
$("leave").addEventListener("click", leaveRoom);
