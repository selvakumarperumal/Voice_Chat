let websocket = null;
let mediaStream = null;
let audioContext = null;
let processor = null;
let isRecording = false;
let hasMessages = false;
let typingMessages = new Map();

const micButton = document.getElementById('micButton');
const micIcon = document.getElementById('micIcon');
const messages = document.getElementById('messages');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const waveform = document.getElementById('waveform');

function clearEmptyState() {
    if (!hasMessages) {
        messages.innerHTML = '';
        hasMessages = true;
    }
}

function base64ToArrayBuffer(base64) {
    const binaryString = window.atob(base64);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes.buffer;
}

function createWavBlob(audioData, sampleRate) {
    const numChannels = 1;
    const bitsPerSample = 16;
    const byteRate = sampleRate * numChannels * bitsPerSample / 8;
    const blockAlign = numChannels * bitsPerSample / 8;
    const dataSize = audioData.byteLength;
    
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    
    const writeString = (view, offset, string) => {
        for (let i = 0; i < string.length; i++) {
            view.setUint8(offset + i, string.charCodeAt(i));
        }
    };
    
    writeString(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeString(view, 8, 'WAVE');
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeString(view, 36, 'data');
    view.setUint32(40, dataSize, true);
    
    const audioArray = new Int16Array(audioData);
    for (let i = 0; i < audioArray.length; i++) {
        view.setInt16(44 + i * 2, audioArray[i], true);
    }
    
    return new Blob([buffer], { type: 'audio/wav' });
}

function addUserAudioMessage(audioData, sampleRate, duration) {
    clearEmptyState();
    
    const now = new Date();
    const timeStr = now.toLocaleTimeString('en-US', { 
        hour: '2-digit', 
        minute: '2-digit'
    });
    
    const arrayBuffer = base64ToArrayBuffer(audioData);
    const wavBlob = createWavBlob(arrayBuffer, sampleRate);
    const audioUrl = URL.createObjectURL(wavBlob);
    
    const template = document.createElement('div');
    template.className = 'message user';
    template.innerHTML = `
        <div class="avatar">👤</div>
        <div class="message-content">
            <div class="audio-player">
                <audio controls autoplay>
                    <source src="${audioUrl}" type="audio/wav">
                </audio>
            </div>
            <div class="message-time">${timeStr}</div>
        </div>
    `;
    
    requestAnimationFrame(() => {
        messages.appendChild(template);
        messages.scrollTop = messages.scrollHeight;
    });
}

function addTypingIndicator(segmentNumber) {
    clearEmptyState();
    
    const template = document.createElement('div');
    template.className = 'message bot';
    template.dataset.segment = segmentNumber;
    template.innerHTML = `
        <div class="avatar">🤖</div>
        <div class="message-content">
            <div class="message-bubble typing">
                <span>Thinking</span>
                <div class="typing-indicator">
                    <div class="typing-dot"></div>
                    <div class="typing-dot"></div>
                    <div class="typing-dot"></div>
                </div>
            </div>
        </div>
    `;
    
    requestAnimationFrame(() => {
        messages.appendChild(template);
        messages.scrollTop = messages.scrollHeight;
        typingMessages.set(segmentNumber, template);
    });
}

function replaceBotTypingWithReply(segmentNumber, text) {
    const typingMessage = typingMessages.get(segmentNumber);
    
    if (typingMessage) {
        const now = new Date();
        const timeStr = now.toLocaleTimeString('en-US', { 
            hour: '2-digit', 
            minute: '2-digit'
        });
        
        typingMessage.innerHTML = `
            <div class="avatar">🤖</div>
            <div class="message-content">
                <div class="message-bubble">${text}</div>
                <div class="message-time">${timeStr}</div>
            </div>
        `;
        
        typingMessages.delete(segmentNumber);
        messages.scrollTop = messages.scrollHeight;
    }
}

function connectWebSocket() {
    // Build WebSocket URL from config
    const wsUrl = `${API_CONFIG.WS_PROTOCOL}://${API_CONFIG.BACKEND_URL}/ws/audio`;
    
    console.log('Connecting to:', wsUrl);
    websocket = new WebSocket(wsUrl);
    
    websocket.onopen = () => {
        console.log('WebSocket connected');
        statusDot.classList.add('active');
        statusText.textContent = 'Connected';
    };
    
    websocket.onmessage = (event) => {
        const data = JSON.parse(event.data);
        
        if (data.type === 'speech_segment') {
            addUserAudioMessage(
                data.audio_data,
                data.sample_rate,
                data.segment_duration
            );
            
            addTypingIndicator(data.segment_number);
        }
        
        if (data.type === 'bot_reply') {
            replaceBotTypingWithReply(
                data.segment_number,
                data.reply
            );
        }
    };
    
    websocket.onerror = (error) => {
        console.error('WebSocket error:', error);
        statusText.textContent = 'Connection error';
    };
    
    websocket.onclose = () => {
        console.log('WebSocket disconnected');
        statusDot.classList.remove('active');
        statusText.textContent = 'Disconnected';
    };
}

async function startRecording() {
    try {
        connectWebSocket();
        
        mediaStream = await navigator.mediaDevices.getUserMedia({ 
            audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
                sampleRate: 16000
            } 
        });
        
        audioContext = new (window.AudioContext || window.webkitAudioContext)({
            sampleRate: 16000
        });
        
        const source = audioContext.createMediaStreamSource(mediaStream);
        processor = audioContext.createScriptProcessor(4096, 1, 1);
        
        processor.onaudioprocess = (e) => {
            if (!isRecording) return;
            
            const inputData = e.inputBuffer.getChannelData(0);
            const int16Data = new Int16Array(inputData.length);
            
            for (let i = 0; i < inputData.length; i++) {
                int16Data[i] = Math.max(-32768, Math.min(32767, inputData[i] * 32768));
            }
            
            if (websocket && websocket.readyState === WebSocket.OPEN) {
                websocket.send(int16Data.buffer);
            }
        };
        
        source.connect(processor);
        processor.connect(audioContext.destination);
        
        isRecording = true;
        micButton.classList.add('recording');
        micIcon.textContent = '⏹';
        waveform.classList.add('active');
        statusText.textContent = 'Listening...';
        
    } catch (error) {
        console.error('Error:', error);
        alert('Microphone access denied: ' + error.message);
    }
}

function stopRecording() {
    isRecording = false;
    
    if (mediaStream) {
        mediaStream.getTracks().forEach(track => track.stop());
    }
    
    if (audioContext) {
        audioContext.close();
    }
    
    if (websocket) {
        websocket.close();
    }
    
    micButton.classList.remove('recording');
    micIcon.textContent = '🎤';
    waveform.classList.remove('active');
    statusText.textContent = 'Ready to chat';
}

micButton.addEventListener('click', () => {
    if (isRecording) {
        stopRecording();
    } else {
        startRecording();
    }
});

window.addEventListener('beforeunload', () => {
    if (isRecording) {
        stopRecording();
    }
});