import { FaceDetector, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const video = document.querySelector("#video");
const statusEl = document.querySelector("#status");
const startBtn = document.querySelector("#start");
const stopBtn = document.querySelector("#stop");
const localCount = document.querySelector("#local-count");
const DB_NAME = "consent-face-captures";
let stream = null, detector = null, running = false, lastCapture = 0, busy = false;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("images", {keyPath:"id", autoIncrement:true});
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function localSave(blob, createdAt) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("images", "readwrite");
    tx.objectStore("images").add({blob, createdAt});
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
}
async function refreshLocalCount() {
  try {
    const db = await openDB();
    const tx = db.transaction("images", "readonly");
    const req = tx.objectStore("images").count();
    req.onsuccess = () => localCount.textContent = `${req.result} image(s) saved in this browser.`;
  } catch { localCount.textContent = "Local storage is unavailable in this browser."; }
}
async function setupDetector() {
  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
  );
  detector = await FaceDetector.createFromOptions(vision, {
    baseOptions: {modelAssetPath:"https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite"},
    runningMode:"VIDEO",
    minDetectionConfidence:0.65
  });
}
async function saveSnapshot() {
  if (busy || !stream || !video.videoWidth) return;
  busy = true;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.86));
    if (!blob) throw new Error("Could not create image");
    const createdAt = new Date().toISOString();
    await localSave(blob, createdAt);
    const form = new FormData();
    form.append("token", window.CAPTURE_TOKEN);
    form.append("image", blob, "face.jpg");
    const response = await fetch("/api/captures", {method:"POST", body:form});
    if (!response.ok) throw new Error(`Server save failed (${response.status})`);
    statusEl.textContent = `Face detected — saved locally and on server at ${new Date(createdAt).toLocaleTimeString()}.`;
    await refreshLocalCount();
  } catch (err) {
    statusEl.textContent = `Capture issue: ${err.message}. Local/server storage may be unavailable.`;
  } finally { busy = false; }
}
function detectLoop() {
  if (!running) return;
  if (video.readyState >= 2 && detector) {
    const result = detector.detectForVideo(video, performance.now());
    if (result.detections?.length && Date.now() - lastCapture > 15000) {
      lastCapture = Date.now();
      saveSnapshot();
    }
  }
  requestAnimationFrame(detectLoop);
}
startBtn.addEventListener("click", async () => {
  startBtn.disabled = true;
  try {
    statusEl.textContent = "Loading face detector…";
    await setupDetector();
    stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:"user"}, audio:false});
    video.srcObject = stream;
    await video.play();
    running = true; stopBtn.disabled = false;
    statusEl.textContent = "Camera is on. Face detection is active; snapshots save automatically.";
    detectLoop();
  } catch (err) {
    statusEl.textContent = `Could not start: ${err.message}. Check camera permission and use HTTPS or localhost.`;
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null; startBtn.disabled = false;
  }
});
function stopMonitoring() {
  running = false;
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; video.srcObject = null;
  startBtn.disabled = false; stopBtn.disabled = true;
  statusEl.textContent = "Monitoring stopped. No further images will be captured.";
}
stopBtn.addEventListener("click", stopMonitoring);
document.querySelector("#clear-local").addEventListener("click", async () => {
  if (!confirm("Delete all locally saved images from this browser? Server copies are not affected.")) return;
  const db = await openDB();
  const tx = db.transaction("images", "readwrite"); tx.objectStore("images").clear();
  tx.oncomplete = refreshLocalCount;
});
window.addEventListener("pagehide", stopMonitoring);
refreshLocalCount();