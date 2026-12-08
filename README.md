# LiveInsert

ค้นหาภาพแล้ว Insert ขึ้นจอในโปรแกรมถ่ายทอดสด (OBS, vMix) แบบ realtime
เป็นแอปติดตั้งได้บน **Windows, macOS, Linux** และใช้เป็นรีโมตบน **มือถือ/แท็บเล็ต (iOS, Android)** ผ่านไอคอนบนหน้าจอโฮม

ทุกอย่างทำงานในเครื่องหน้างาน ไม่พึ่งอินเทอร์เน็ต ภาพจึงขึ้นจอเร็วและไม่สะดุดเมื่อเน็ตหลุด

---

## 1. สร้างไฟล์ติดตั้ง (.exe / .dmg / .AppImage) ด้วย GitHub — ทำครั้งเดียว

ไม่ต้องติดตั้งเครื่องมืออะไรในเครื่อง GitHub จะสร้างไฟล์ติดตั้งให้ครบทั้ง 3 ระบบ

1. สร้าง repository ใหม่บน GitHub (Private ได้) เช่น `liveinsert`
2. อัปโหลดไฟล์ทั้งหมดในโฟลเดอร์นี้ขึ้นไป **รวมถึงโฟลเดอร์ `.github`** (ถ้าใช้หน้าเว็บ: Add file → Upload files แล้วลากทั้งโฟลเดอร์)
   หรือใช้คำสั่ง:
   ```
   git init && git add . && git commit -m "LiveInsert 1.0.0"
   git branch -M main
   git remote add origin https://github.com/<ชื่อบัญชี>/liveinsert.git
   git push -u origin main
   ```
3. ไปที่แท็บ **Actions** → รอ "Build installers" เสร็จ (ประมาณ 5–10 นาที)
4. กดเข้าไปที่รอบที่เสร็จ → ส่วน **Artifacts** ดาวน์โหลด
   `LiveInsert-Windows` (.exe), `LiveInsert-macOS` (.dmg ทั้ง Apple Silicon และ Intel), `LiveInsert-Linux` (.AppImage)

ออกเวอร์ชันใหม่: แก้ `"version"` ใน `package.json` แล้ว push tag เช่น `git tag v1.0.1 && git push --tags`
ไฟล์ติดตั้งจะไปอยู่ในหน้า **Releases** ให้ดาวน์โหลดได้ถาวร

## 2. ติดตั้ง

| ระบบ | วิธีติดตั้ง | ครั้งแรกที่เปิด |
| --- | --- | --- |
| Windows | ดับเบิลคลิก `LiveInsert-…-win-x64.exe` | ถ้าขึ้น "Windows protected your PC" กด More info → Run anyway · ถ้าถาม Firewall ให้กด **Allow** (ต้องอนุญาต ไม่งั้นเครื่อง OBS อื่นเชื่อมไม่ได้) |
| macOS | เปิด `.dmg` ลาก LiveInsert ไปที่ Applications (`arm64` = Mac ชิป M, `x64` = Mac Intel) | คลิกขวาที่แอป → Open → Open · ถ้าขึ้นว่าแอปเสียหาย ให้รัน `xattr -cr /Applications/LiveInsert.app` ใน Terminal |
| Linux | `chmod +x LiveInsert-*.AppImage` แล้วดับเบิลคลิก | — |

คำเตือนตอนเปิดครั้งแรกเกิดเพราะแอปยังไม่ได้ซื้อใบรับรอง (code signing) จาก Microsoft/Apple — ใช้งานได้ปกติ

## 3. ใช้งาน

1. เปิดแอป LiveInsert → ขึ้นแผงควบคุมทันที
2. เมนู **LiveInsert → คัดลอกลิงก์ Output สำหรับ OBS / vMix** (หรือ Ctrl/Cmd+Shift+C)
3. **OBS:** Sources → + → Browser → วางลิงก์ → Width 1920, Height 1080 → วางไว้บนสุดของ Scene
   **vMix:** Add Input → Web Browser → วางลิงก์ → ใช้เป็น Overlay
4. ลากภาพมาวางในแอป → คลิกภาพ → กด **TAKE**

| การกระทำ | วิธี |
| --- | --- |
| ค้นหา | `/` แล้วพิมพ์ชื่อหรือแท็ก · Enter = เลือกภาพแรก |
| ขึ้นจอ | TAKE หรือ Enter · ดับเบิลคลิกภาพ = ขึ้นจอทันที |
| เอาออก | ปุ่ม "ออก" รายเลเยอร์ · CLEAR เลเยอร์ · Esc = CLEAR ทั้งหมด |
| แก้ชื่อ / แท็ก / ลบ | "แก้ไขชื่อ / แท็ก" ใต้ Preview |
| รายงานการออกอากาศ | ปุ่ม "รายงาน CSV" |
| ทดสอบหน้า Output | เมนู LiveInsert → เปิดหน้า Output เพื่อทดสอบ |
| สำรองข้อมูล | เมนู LiveInsert → เปิดโฟลเดอร์ข้อมูล → คัดลอกทั้งโฟลเดอร์ |

**เลเยอร์ซ้อนกันได้ 4 ชั้น:** เต็มจอ (ล่างสุด) · Lower third (ซ้ายล่าง) · มุมล่างขวา · โลโก้ (ขวาบน)
ภาพ PNG/WebP **โปร่งใสขนาด 16:9** (เช่น 1920×1080) จะแสดงเต็มเฟรมตามที่ออกแบบไว้ — แนะนำทำกราฟิกแบบนี้เพื่อคุมตำแหน่งเองได้ 100%

**ปิดแอประหว่างออกอากาศ:** แอปจะถามยืนยันก่อน ถ้าปิดไปแล้ว หน้า Output ใน OBS จะค้างภาพล่าสุดไว้ และกลับมาทำงานเองเมื่อเปิดแอปใหม่

## 4. ใช้มือถือ / แท็บเล็ตเป็นรีโมต

1. มือถือต่อ WiFi วงเดียวกับเครื่องที่เปิดแอป
2. เปิดเบราว์เซอร์ไปที่ลิงก์เดียวกับ Output แต่ตัด `/output?id=out-1` ออก เช่น `http://192.168.1.20:8080/`
3. **iPhone/iPad:** Safari → ปุ่มแชร์ → Add to Home Screen
   **Android:** Chrome → เมนู ⋮ → Add to Home screen
   จะได้ไอคอน LiveInsert บนหน้าจอ เปิดแล้วเต็มจอเหมือนแอป

(เป็นทางลัดของหน้าเว็บ ไม่ใช่แอปจาก App Store / Play Store และใช้ได้เฉพาะเมื่อต่อ WiFi วงเดียวกับเครื่องที่เปิดแอป)

## 5. ตั้ง PIN (แนะนำเมื่อ WiFi ใช้ร่วมกับผู้ร่วมงาน)

ตั้งตัวแปร `PIN` ก่อนเปิดแอปหรือเซิร์ฟเวอร์ เช่น `PIN=1234` — หน้า Output ไม่ต้องใช้ PIN (ดูได้อย่างเดียว)

## สำหรับนักพัฒนา

```
npm install          # ครั้งแรก
npm start            # เปิดแอปเดสก์ท็อป
npm run server       # รันแค่เซิร์ฟเวอร์ (ไม่ต้อง npm install ใช้ Node.js 18+)
npm run dist         # สร้างไฟล์ติดตั้งของระบบที่ใช้อยู่ → โฟลเดอร์ dist/
```

| ไฟล์ | หน้าที่ |
| --- | --- |
| `server.js` | เซิร์ฟเวอร์ HTTP + WebSocket + เก็บข้อมูล (ไม่มี dependency) |
| `app/main.js` | แอปเดสก์ท็อป (Electron) เปิดเซิร์ฟเวอร์และหน้าต่างแผงควบคุม |
| `public/` | หน้าแผงควบคุม (`index.html`) และหน้า Output (`output.html`) |
| `.github/workflows/build.yml` | สร้างไฟล์ติดตั้ง 3 ระบบอัตโนมัติ |

ข้อมูลเก็บเป็นไฟล์ JSON ในโฟลเดอร์ข้อมูลของแอป (`media.json`, `state.json`, `air-log.ndjson`, `media/`)
