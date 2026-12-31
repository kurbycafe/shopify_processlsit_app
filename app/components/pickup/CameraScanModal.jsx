import { useEffect, useRef } from "react";
import { Modal, Text } from "@shopify/polaris";

const VIEW_ID = "pickup-camera-view";

// The scanner library of the inspection screen, loaded on first use and pinned to one checked version.
let library;
function loadScanner() {
  if (window.Html5Qrcode) return Promise.resolve();
  library ||= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js";
    script.integrity = "sha384-c9d8RFSL+u3exBOJ4Yp3HUJXS4znl9f+z66d1y54ig+ea249SpqR+w1wyvXz/lk+";
    script.crossOrigin = "anonymous";
    script.onload = resolve;
    script.onerror = () => { library = undefined; reject(new Error("scanner library")); };
    document.body.appendChild(script);
  });
  return library;
}

/** Mount to open the camera; reports the first QR it reads. */
export default function CameraScanModal({ onScan, onError, onClose }) {
  const callbacks = useRef();
  callbacks.current = { onScan, onError };

  useEffect(() => {
    let closed = false;
    let scanner;
    const stop = () => { if (scanner?.isScanning) scanner.stop().catch(() => {}); };
    (async () => {
      try {
        await loadScanner();
        if (closed) return;
        scanner = new window.Html5Qrcode(VIEW_ID);
        await scanner.start({ facingMode: "environment" }, { fps: 15, qrbox: { width: 240, height: 240 } }, (text) => {
          if (closed) return;
          closed = true;
          callbacks.current.onScan(text);
        }, () => {});
        // Closed while the camera was still starting: switch it off again.
        if (closed) stop();
      } catch (error) {
        console.warn("[Pickup camera]", error);
        if (!closed) callbacks.current.onError();
      }
    })();
    return () => { closed = true; stop(); };
  }, []);

  return (
    <Modal open onClose={onClose} title="카메라로 QR 스캔">
      <Modal.Section>
        <div id={VIEW_ID} style={{ width: "100%", maxWidth: 360, minHeight: 240, margin: "0 auto", borderRadius: 8, overflow: "hidden" }} />
        <Text as="p" alignment="center" tone="subdued">고객 앱의 픽업 확인증 QR을 비춰 주세요.</Text>
      </Modal.Section>
    </Modal>
  );
}
