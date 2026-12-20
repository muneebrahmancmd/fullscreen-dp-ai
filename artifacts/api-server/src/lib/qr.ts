import QRCode from "qrcode";

/**
 * Convert the raw WhatsApp QR payload (the string emitted by the `qr` event)
 * into a PNG data URL the browser can render directly in an <img>.
 */
export async function qrToDataUrl(qr: string): Promise<string> {
  if (!qr || typeof qr !== "string") {
    throw new Error("Empty QR payload from WhatsApp");
  }
  return QRCode.toDataURL(qr, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 320,
    color: { dark: "#000000", light: "#FFFFFF" },
  });
}
