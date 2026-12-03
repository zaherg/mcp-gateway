import ApplicationServices
import Cocoa
import Foundation
import ImageIO
import Vision

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var val: AnyObject?
  let err = AXUIElementCopyAttributeValue(el, name as CFString, &val)
  return err == .success ? val : nil
}

func jsonPrint(_ object: Any) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
        let text = String(data: data, encoding: .utf8)
  else {
    fputs("{\"error\":\"json_encode_failed\"}\n", stderr)
    exit(2)
  }
  print(text)
}

func fail(_ message: String, extra: [String: Any] = [:]) -> Never {
  var payload: [String: Any] = ["ok": false, "error": message]
  for (k, v) in extra { payload[k] = v }
  jsonPrint(payload)
  exit(1)
}

func isScreenLocked() -> Bool {
  guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
    return false
  }
  if let locked = dict["CGSSessionScreenIsLocked"] as? Bool {
    return locked
  }
  if let lockedNum = dict["CGSSessionScreenIsLocked"] as? NSNumber {
    return lockedNum.boolValue
  }
  return false
}

func trayButton(for app: AXUIElement) -> AXUIElement? {
  guard let extras = attr(app, "AXExtrasMenuBar"),
        let children = attr(extras as! AXUIElement, kAXChildrenAttribute) as? [AXUIElement]
  else { return nil }
  return children.first
}

func readTrayItems(for app: AXUIElement, pressPrefix: String? = nil) -> (items: [String], clicked: String?) {
  guard let button = trayButton(for: app) else { return ([], nil) }
  AXUIElementPerformAction(button, kAXPressAction as CFString)
  var menuItems: [AXUIElement] = []
  for _ in 0..<15 {
    Thread.sleep(forTimeInterval: 0.08)
    if let menus = attr(button, kAXChildrenAttribute) as? [AXUIElement] {
      for m in menus {
        if let items = attr(m, kAXChildrenAttribute) as? [AXUIElement], !items.isEmpty {
          menuItems = items
          break
        }
      }
    }
    if !menuItems.isEmpty { break }
  }
  let titles = menuItems.compactMap { attr($0, kAXTitleAttribute) as? String }.filter { !$0.isEmpty }
  if let prefix = pressPrefix {
    for item in menuItems {
      let title = attr(item, kAXTitleAttribute) as? String ?? ""
      if title == prefix || title.hasPrefix(prefix) {
        let enabled = (attr(item, kAXEnabledAttribute) as? Bool) ?? true
        if !enabled {
          AXUIElementPerformAction(button, kAXCancelAction as CFString)
          fail("Tray item is disabled: \(title)", extra: ["items": titles])
        }
        let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
        if err != .success {
          AXUIElementPerformAction(button, kAXCancelAction as CFString)
          fail("AXPress failed on tray item \(title) (code \(err.rawValue))", extra: ["items": titles])
        }
        return (titles, title)
      }
    }
    AXUIElementPerformAction(button, kAXCancelAction as CFString)
    return (titles, nil)
  }
  AXUIElementPerformAction(button, kAXCancelAction as CFString)
  return (titles, nil)
}

func mainWindowInfo(pid: Int) -> (id: Int?, title: String?) {
  guard let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else {
    return (nil, nil)
  }
  for w in list {
    guard let ownerPid = w[kCGWindowOwnerPID as String] as? Int, ownerPid == pid,
          let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
          let onscreen = w[kCGWindowIsOnscreen as String] as? Int, onscreen == 1,
          let wid = w[kCGWindowNumber as String] as? Int
    else { continue }
    let name = w[kCGWindowName as String] as? String
    return (wid, name)
  }
  return (nil, nil)
}

func runOcr(imagePath: String) {
  let url = URL(fileURLWithPath: imagePath)
  guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
        let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil)
  else {
    fail("Could not load image at \(imagePath)")
  }
  var observations: [VNRecognizedTextObservation] = []
  var ocrError: Error?
  let request = VNRecognizeTextRequest { req, err in
    ocrError = err
    observations = (req.results as? [VNRecognizedTextObservation]) ?? []
  }
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = false
  if #available(macOS 14.0, *) {
    if let cpu = (try? request.supportedComputeStageDevices)?[.main]?.first(where: {
      if case .cpu = $0 { return true }
      return false
    }) {
      request.setComputeDevice(cpu, for: .main)
    }
  }
  let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
  do {
    try handler.perform([request])
  } catch {
    fail("Vision OCR failed: \(error.localizedDescription)")
  }
  if let err = ocrError {
    fail("Vision OCR error: \(err.localizedDescription)")
  }
  let sorted = observations.sorted { a, b in
    if abs(a.boundingBox.midY - b.boundingBox.midY) > 0.015 {
      return a.boundingBox.midY > b.boundingBox.midY
    }
    return a.boundingBox.minX < b.boundingBox.minX
  }
  let lines = sorted.compactMap { $0.topCandidates(1).first?.string }
  jsonPrint(["ok": true, "lines": lines])
}

let args = CommandLine.arguments
guard args.count >= 2 else {
  fail("Usage: ax-bridge <status|tray-list|tray-click|menu-list|menu-click|window-id|ocr> ...")
}

let command = args[1]

if command == "ocr" {
  guard args.count >= 3 else { fail("Usage: ax-bridge ocr <imagePath>") }
  runOcr(imagePath: args[2])
  exit(0)
}

guard args.count >= 3, let pidInt = Int(args[2]) else {
  fail("Expected integer PID as second argument")
}
let pid = pid_t(pidInt)
let trusted = AXIsProcessTrusted()
let app = AXUIElementCreateApplication(pid)

switch command {
case "status":
  let win = mainWindowInfo(pid: pidInt)
  let hasTray = trayButton(for: app) != nil
  let tray = hasTray ? readTrayItems(for: app).items : []
  jsonPrint([
    "ok": true,
    "axTrusted": trusted,
    "screenLocked": isScreenLocked(),
    "hasTray": hasTray,
    "trayItems": tray,
    "windowId": win.id as Any,
    "windowTitle": win.title as Any,
  ])

case "window-id":
  let win = mainWindowInfo(pid: pidInt)
  jsonPrint([
    "ok": true,
    "screenLocked": isScreenLocked(),
    "windowId": win.id as Any,
    "windowTitle": win.title as Any,
  ])

case "tray-list":
  guard trusted else { fail("macOS Accessibility permission is not granted (AXIsProcessTrusted=false)") }
  let res = readTrayItems(for: app)
  if res.items.isEmpty { fail("No tray menu items found for PID \(pidInt)") }
  jsonPrint(["ok": true, "items": res.items])

case "tray-click":
  guard trusted else { fail("macOS Accessibility permission is not granted (AXIsProcessTrusted=false)") }
  guard args.count >= 4 else { fail("Usage: ax-bridge tray-click <pid> <prefix>") }
  let prefix = args[3]
  let res = readTrayItems(for: app, pressPrefix: prefix)
  guard let clicked = res.clicked else {
    fail("Tray item not found matching '\(prefix)'", extra: ["items": res.items])
  }
  jsonPrint(["ok": true, "clicked": clicked])

case "menu-list":
  guard trusted else { fail("macOS Accessibility permission is not granted (AXIsProcessTrusted=false)") }
  guard let mb = attr(app, kAXMenuBarAttribute),
        let menus = attr(mb as! AXUIElement, kAXChildrenAttribute) as? [AXUIElement]
  else { fail("No application menu bar found for PID \(pidInt)") }
  if args.count >= 4 {
    let targetMenu = args[3]
    for m in menus {
      if (attr(m, kAXTitleAttribute) as? String) == targetMenu {
        var items: [String] = []
        if let submenus = attr(m, kAXChildrenAttribute) as? [AXUIElement] {
          for sm in submenus {
            if let children = attr(sm, kAXChildrenAttribute) as? [AXUIElement] {
              items.append(contentsOf: children.compactMap { attr($0, kAXTitleAttribute) as? String }.filter { !$0.isEmpty })
            }
          }
        }
        jsonPrint(["ok": true, "menu": targetMenu, "items": items])
        exit(0)
      }
    }
    fail("Menu '\(targetMenu)' not found")
  } else {
    let titles = menus.compactMap { attr($0, kAXTitleAttribute) as? String }.filter { !$0.isEmpty }
    jsonPrint(["ok": true, "menus": titles])
  }

case "menu-click":
  guard trusted else { fail("macOS Accessibility permission is not granted (AXIsProcessTrusted=false)") }
  guard args.count >= 5 else { fail("Usage: ax-bridge menu-click <pid> <menuTitle> <itemPrefix>") }
  let targetMenu = args[3]
  let itemPrefix = args[4]
  guard let mb = attr(app, kAXMenuBarAttribute),
        let menus = attr(mb as! AXUIElement, kAXChildrenAttribute) as? [AXUIElement]
  else { fail("No application menu bar found for PID \(pidInt)") }
  for m in menus {
    if (attr(m, kAXTitleAttribute) as? String) == targetMenu {
      var seen: [String] = []
      if let submenus = attr(m, kAXChildrenAttribute) as? [AXUIElement] {
        for sm in submenus {
          if let children = attr(sm, kAXChildrenAttribute) as? [AXUIElement] {
            for item in children {
              let t = attr(item, kAXTitleAttribute) as? String ?? ""
              if !t.isEmpty { seen.append(t) }
              if t == itemPrefix || t.hasPrefix(itemPrefix) {
                let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
                if err != .success {
                  fail("AXPress failed on menu '\(targetMenu)' -> '\(t)' (code \(err.rawValue))")
                }
                jsonPrint(["ok": true, "menu": targetMenu, "clicked": t])
                exit(0)
              }
            }
          }
        }
      }
      fail("Menu item not found matching '\(itemPrefix)' in '\(targetMenu)'", extra: ["items": seen])
    }
  }
  fail("Menu '\(targetMenu)' not found")

default:
  fail("Unknown command: \(command)")
}
