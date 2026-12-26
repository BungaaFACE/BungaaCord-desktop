let peerGainNodes = {}; // Хранит GainNode для каждого участника { user_uuidv4: gainNode }
let peerVolumes = {}; // Хранит громкость для каждого участника { user_uuidv4: volume }
let peerAudioElements = {}; // Хранит <audio> элементы для каждого участника { user_uuidv4: audioEl }


// Перевод громкости участника из процентов в gainNode громкость
function convertVolumeToGainNode(volume) {
    if (volume === 0) return 0;
    if (volume === 100) return 1;

    const db = (volume - 100) * 0.12;
    return Math.pow(10, db / 20);
}

// Общий выход голосового чата не затрагивает звуки интерфейса и трансляций.
let voiceOutput = null;

function syncVoiceOutput() {
    if (voiceOutput) voiceOutput.gain.value = isDeafened ? 0 : 1;
}

async function createGainNodeForPeer(peerUuid, stream) {
    try {
        const ctx = await getAudioContext();
        if (!voiceOutput || voiceOutput.context !== ctx) {
            voiceOutput = ctx.createGain();
            syncVoiceOutput();
            voiceOutput.connect(ctx.destination);
        }

        const gainNode = ctx.createGain();
        gainNode.gain.value = convertVolumeToGainNode(peerVolumes[peerUuid] ?? 100);
        stream.connect(gainNode);
        peerGainNodes[peerUuid]?.disconnect();
        peerGainNodes[peerUuid] = gainNode;
        gainNode.connect(voiceOutput);
    } catch (err) {
        console.error('Error creating GainNode:', err);
        console.log(`❌ Ошибка создания GainNode для ${peerUuid}: ${err.message}`);
    }
}

// Регулировка громкости участника через GainNode
function setPeerVolume(peerUuid, volume) {
    const peerGainNode = peerGainNodes[peerUuid];
    if (peerGainNode) {
        peerGainNode.gain.setTargetAtTime(
            convertVolumeToGainNode(volume),
            window.audioCtx.currentTime,
            0.01
        );
        
        // Обновляем отображение
        const volumeValueElement = document.querySelector(`.volume-value[data-peer-uuid="${peerUuid}"]`);
        if (volumeValueElement) {
            volumeValueElement.textContent = `${volume}%`;
        }
        
        peerVolumes[peerUuid] = volume;
        // Сохраняем громкость участника
        saveSettings();
    } else {
        console.log(`⚠ GainNode не найден для ${peerUuid}`);
    }
}
