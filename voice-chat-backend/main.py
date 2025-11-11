from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
import torch
import numpy as np
from datetime import datetime
from typing import List
import base64
import asyncio

app = FastAPI()

# CORS configuration for separate frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://localhost:5500",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:5500",
        "http://localhost:8080",
        # Add your frontend URL here
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

print("Loading Silero VAD model...")
model, utils = torch.hub.load(repo_or_dir='snakers4/silero-vad',
                              model='silero_vad',
                              force_reload=False,
                              onnx=False)

(get_speech_timestamps, save_audio, read_audio, VADIterator, collect_chunks) = utils
print("✅ Silero VAD model loaded")

SAMPLE_RATE = 16000
VAD_CHUNK_SIZE = 512

async def generate_bot_reply(segment_number: int, duration: float, audio_data: str) -> str:
    """
    Async function for bot reply generation.
    Replace with your LLM logic.
    """
    await asyncio.sleep(1)
    
    responses = [
        "I heard you! That was interesting.",
        "Thank you for sharing that with me.",
        "I'm listening. Please continue.",
        "That's a great point you made.",
        "I understand what you're saying.",
        "Interesting perspective!",
        "Tell me more about that.",
        "I see what you mean.",
        "That makes sense to me.",
        "Thanks for the input!"
    ]
    
    import random
    response = random.choice(responses)
    return response

class AudioProcessor:
    def __init__(self, sample_rate=SAMPLE_RATE):
        self.sample_rate = sample_rate
        self.vad_iterator = VADIterator(
            model,
            threshold=0.5,
            sampling_rate=sample_rate,
            min_silence_duration_ms=600,
            speech_pad_ms=100
        )
        self.speech_buffer: List[np.ndarray] = []
        self.audio_accumulator: List[np.ndarray] = []
        self.is_speaking = False
        self.segment_count = 0
        
    def reset_buffer(self):
        self.speech_buffer = []
        
    def process_audio(self, audio_chunk: bytes) -> dict:
        audio_int16 = np.frombuffer(audio_chunk, dtype=np.int16)
        audio_float32 = audio_int16.astype(np.float32) / 32768.0
        
        self.audio_accumulator.append(audio_float32)
        accumulated_audio = np.concatenate(self.audio_accumulator)
        
        result = None
        
        while len(accumulated_audio) >= VAD_CHUNK_SIZE:
            chunk_to_process = accumulated_audio[:VAD_CHUNK_SIZE]
            accumulated_audio = accumulated_audio[VAD_CHUNK_SIZE:]
            
            result = self._process_vad_chunk(chunk_to_process)
            if result and result.get("type") == "speech_segment":
                self.audio_accumulator = [accumulated_audio] if len(accumulated_audio) > 0 else []
                return result
        
        self.audio_accumulator = [accumulated_audio] if len(accumulated_audio) > 0 else []
        return None
    
    def _process_vad_chunk(self, audio_float32: np.ndarray) -> dict:
        audio_tensor = torch.from_numpy(audio_float32)
        
        try:
            speech_dict = self.vad_iterator(audio_tensor, return_seconds=False)
        except Exception as e:
            print(f"VAD Error: {e}")
            return None
        
        if speech_dict:
            if 'start' in speech_dict:
                self.is_speaking = True
                self.reset_buffer()
                self.speech_buffer.append(audio_float32)
                print(f"🎤 Speech started")
                
            elif 'end' in speech_dict:
                if self.is_speaking:
                    self.speech_buffer.append(audio_float32)
                    
                    if self.speech_buffer:
                        complete_segment = np.concatenate(self.speech_buffer)
                        self.segment_count += 1
                        segment_duration = len(complete_segment) / self.sample_rate
                        
                        print(f"💾 Speech ended: {segment_duration:.2f}s (Segment #{self.segment_count})")
                        
                        audio_int16 = (complete_segment * 32768).astype(np.int16)
                        audio_bytes = audio_int16.tobytes()
                        audio_base64 = base64.b64encode(audio_bytes).decode('utf-8')
                        
                        result = {
                            "type": "speech_segment",
                            "segment_duration": segment_duration,
                            "segment_number": self.segment_count,
                            "sample_rate": self.sample_rate,
                            "num_samples": len(complete_segment),
                            "audio_data": audio_base64,
                            "timestamp": datetime.now().isoformat()
                        }
                        
                        self.is_speaking = False
                        self.reset_buffer()
                        return result
        else:
            if self.is_speaking:
                self.speech_buffer.append(audio_float32)
        
        return None
    
    def cleanup(self):
        self.reset_buffer()
        self.vad_iterator.reset_states()
        self.audio_accumulator = []

audio_processors = {}

@app.get("/")
async def root():
    return {
        "message": "Voice Chat API",
        "version": "1.0",
        "endpoints": {
            "websocket": "/ws/audio"
        }
    }

@app.get("/health")
async def health_check():
    return {"status": "healthy", "timestamp": datetime.now().isoformat()}

@app.websocket("/ws/audio")
async def audio_websocket(websocket: WebSocket):
    await websocket.accept()
    client_id = id(websocket)
    print(f"🔌 Client connected: {client_id}")
    
    audio_processors[client_id] = AudioProcessor()
    
    try:
        while True:
            audio_chunk = await websocket.receive_bytes()
            result = audio_processors[client_id].process_audio(audio_chunk)
            
            if result and result.get("type") == "speech_segment":
                await websocket.send_json(result)
                
                asyncio.create_task(
                    process_and_send_bot_reply(
                        websocket,
                        result["segment_number"],
                        result["segment_duration"],
                        result["audio_data"]
                    )
                )
            
    except WebSocketDisconnect:
        print(f"🔌 Client disconnected: {client_id}")
        if client_id in audio_processors:
            audio_processors[client_id].cleanup()
            del audio_processors[client_id]
            
    except Exception as e:
        print(f"❌ Error: {e}")
        if client_id in audio_processors:
            audio_processors[client_id].cleanup()
            del audio_processors[client_id]
        await websocket.close()

async def process_and_send_bot_reply(websocket: WebSocket, segment_number: int, duration: float, audio_data: str):
    try:
        print(f"🤖 Generating bot reply for segment #{segment_number}...")
        bot_reply = await generate_bot_reply(segment_number, duration, audio_data)
        print(f"✅ Bot reply ready: {bot_reply}")
        
        await websocket.send_json({
            "type": "bot_reply",
            "reply": bot_reply,
            "segment_number": segment_number,
            "timestamp": datetime.now().isoformat()
        })
        
    except Exception as e:
        print(f"❌ Error generating bot reply: {e}")

if __name__ == "__main__":
    import uvicorn
    # Run on port 8000
    uvicorn.run(app, host="localhost", port=8001)