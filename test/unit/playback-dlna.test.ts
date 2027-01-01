import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { DlnaRenderer, didlLite, formatUpnpTime, parseProtocolInfo, parseUpnpTime } from "../../src/playback/dlna.ts";
import { PlaybackError } from "../../src/playback/errors.ts";
import { normalizeMimeType, playsType } from "../../src/playback/renderer.ts";
import { fetchDeviceDescription, parseDeviceDescription, parseSsdpNotify, parseSsdpResponse } from "../../src/playback/ssdp.ts";
import { announcedLocations, forgetAnnouncements, PlaybackService, rememberAnnouncement } from "../../src/playback/service.ts";
import { escapeXml, unescapeXml, xmlText } from "../../src/playback/xml.ts";
import { startFakeDlna } from "../helpers/fakeDlna.ts";

test("an SSDP answer gives its location; anything else is ignored", () => {
  const answer = parseSsdpResponse(
    "HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nLOCATION: http://192.168.1.50:49152/description.xml\r\n" +
      "ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\nUSN: uuid:abc::urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n"
  );
  assert.deepEqual(answer, {
    location: "http://192.168.1.50:49152/description.xml",
    st: "urn:schemas-upnp-org:device:MediaRenderer:1",
    usn: "uuid:abc::urn:schemas-upnp-org:device:MediaRenderer:1",
  });
  assert.equal(parseSsdpResponse("NOTIFY * HTTP/1.1\r\nLOCATION: http://x/\r\n\r\n"), undefined);
  assert.equal(parseSsdpResponse("HTTP/1.1 200 OK\r\nST: x\r\n\r\n"), undefined);
});

test("XML text is read in any namespace and unescaped", () => {
  assert.equal(xmlText("<s:Body><u:X><CurrentVolume> 42 </CurrentVolume></u:X></s:Body>", "CurrentVolume"), "42");
  assert.equal(xmlText("<a><b/></a>", "b"), "");
  assert.equal(xmlText("<a/>", "missing"), undefined);
  assert.equal(unescapeXml("A &amp; B &lt;3 &#233;&#x41;"), "A & B <3 éA");
  assert.equal(escapeXml(`<"A" & 'B'>`), "&lt;&quot;A&quot; &amp; &apos;B&apos;&gt;");
});

test("the media renderer is found in a device list, with its services as absolute URLs", () => {
  const xml = `<root><URLBase>http://10.0.0.5:8080/base/</URLBase><device>
    <deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType><UDN>uuid:server</UDN>
    <serviceList><service><serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType><controlURL>/cd</controlURL></service></serviceList>
    <deviceList><device>
      <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
      <friendlyName>Denon &amp; Co</friendlyName><manufacturer>Denon</manufacturer><modelName>AVR-X3800H</modelName>
      <UDN>uuid:renderer</UDN>
      <serviceList>
        <service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>av/control</controlURL><eventSubURL>/av/event</eventSubURL></service>
        <service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType><controlURL>/rc/control</controlURL></service>
      </serviceList>
    </device></deviceList></device></root>`;
  const device = parseDeviceDescription(xml, "http://10.0.0.5:8080/description.xml");
  assert.deepEqual(device, {
    udn: "uuid:renderer",
    name: "Denon & Co",
    manufacturer: "Denon",
    model: "AVR-X3800H",
    location: "http://10.0.0.5:8080/description.xml",
    avTransport: {
      type: "urn:schemas-upnp-org:service:AVTransport:1",
      controlUrl: "http://10.0.0.5:8080/base/av/control",
      eventSubUrl: "http://10.0.0.5:8080/av/event",
    },
    renderingControl: { type: "urn:schemas-upnp-org:service:RenderingControl:1", controlUrl: "http://10.0.0.5:8080/rc/control" },
  });
  // a media server only: no renderer
  assert.equal(parseDeviceDescription(xml.replace("MediaRenderer", "Printer"), "http://x/"), undefined);
});

test("UPnP times, protocol info and DIDL-Lite", () => {
  assert.equal(parseUpnpTime("0:04:16"), 256_000);
  assert.equal(parseUpnpTime("1:02:03.5"), 3_723_500);
  assert.equal(parseUpnpTime("NOT_IMPLEMENTED"), undefined);
  assert.equal(formatUpnpTime(3_723_500), "1:02:03.500");
  assert.deepEqual(parseProtocolInfo("http-get:*:audio/mpeg:*,http-get:*:audio/x-flac:DLNA.ORG_PN=FLAC,rtsp-rtp-udp:*:audio/L16:*,http-get:*:audio/mp3:*"), [
    "audio/mpeg",
    "audio/flac",
  ]);
  const didl = didlLite({ url: "http://h/api/media/t?a=1&b=2", mimeType: "audio/flac", title: "Heroes & Ghosts", artist: "The <Gathering>", durationMs: 256_000 });
  assert.match(didl, /<dc:title>Heroes &amp; Ghosts<\/dc:title>/);
  assert.match(didl, /<upnp:artist>The &lt;Gathering&gt;<\/upnp:artist>/);
  assert.match(didl, /protocolInfo="http-get:\*:audio\/flac:\*" duration="0:04:16.000">http:\/\/h\/api\/media\/t\?a=1&amp;b=2<\/res>/);
});

test("formats: names devices use count as the same type", () => {
  assert.equal(normalizeMimeType("audio/x-flac"), "audio/flac");
  assert.equal(normalizeMimeType("audio/mp3"), "audio/mpeg");
  assert.equal(playsType(["audio/mpeg", "audio/x-flac"], "audio/flac"), true);
  assert.equal(playsType(["audio/mpeg"], "audio/flac"), false);
  assert.equal(playsType(["audio/ogg"], "audio/opus"), true);
  assert.equal(playsType(undefined, "audio/x-ape"), true);
});

test("a DLNA renderer loads, plays, seeks, sets the volume and reports its state", async () => {
  const fake = await startFakeDlna({ durationMs: 120_000 });
  try {
    const device = await fetchDeviceDescription(fake.location);
    assert.ok(device);
    assert.equal(device.name, "Living Room & Kitchen");
    const renderer = new DlnaRenderer(device);
    assert.deepEqual(renderer.capabilities, { play: true, pause: true, stop: true, seek: true, volume: true, mute: true });
    assert.deepEqual(await renderer.formats(), ["audio/mpeg", "audio/flac"]);

    await renderer.load({ url: "http://192.168.1.17:16882/api/media/abc", mimeType: "audio/flac", title: "Bleak", artist: "Opeth", album: "Blackwater Park" });
    assert.equal(fake.state.uri, "http://192.168.1.17:16882/api/media/abc");
    assert.match(fake.state.metadata ?? "", /Bleak/);
    await renderer.play();
    await renderer.seek(30_000);
    const status = await renderer.status();
    assert.equal(status.transport, "playing");
    assert.ok(status.positionMs !== undefined && status.positionMs >= 30_000 && status.positionMs < 32_000);
    assert.equal(status.durationMs, 120_000);
    assert.deepEqual(fake.calls.find((call) => call.action === "Seek")?.args, { InstanceID: "0", Unit: "REL_TIME", Target: "0:00:30.000" });

    await renderer.setVolume(0.25);
    await renderer.setMute(true);
    assert.deepEqual(await renderer.volume(), { volume: 0.25, muted: true });

    await renderer.pause();
    assert.equal((await renderer.status()).transport, "paused");
  } finally {
    await fake.close();
  }
});

test("a refusal is a UPnP error, and a device that does not answer times out", async () => {
  const fake = await startFakeDlna({ refuse: ["Play"] });
  try {
    const device = await fetchDeviceDescription(fake.location);
    assert.ok(device);
    const renderer = new DlnaRenderer(device, 200, 400);
    await assert.rejects(renderer.play(), (error: unknown) =>
      error instanceof PlaybackError && error.code === "UPNP_ERROR" && error.status === 409 && /701/.test(error.message)
    );
    fake.hang(true);
    await assert.rejects(renderer.stop(), (error: unknown) => error instanceof PlaybackError && error.code === "COMMAND_TIMEOUT" && error.status === 504);
    // a load waits longer than another command: a TV may take its time to answer it
    let started = performance.now();
    await assert.rejects(renderer.load({ url: "http://192.0.2.1/media/x", mimeType: "audio/mpeg", title: "x" }), (error: unknown) => error instanceof PlaybackError && error.code === "COMMAND_TIMEOUT");
    assert.ok(performance.now() - started >= 350);
    started = performance.now();
    await assert.rejects(renderer.pause(), (error: unknown) => error instanceof PlaybackError && error.code === "COMMAND_TIMEOUT");
    assert.ok(performance.now() - started < 350);
  } finally {
    await fake.close();
  }
});

const notify = (nts: string, nt: string, extra = "") =>
  "NOTIFY * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nCACHE-CONTROL: max-age=1800\r\n" +
  "LOCATION: http://192.168.1.17:49494/description.xml\r\n" +
  `NT: ${nt}\r\nNTS: ${nts}\r\nUSN: uuid:GMediaRender-1_0-000-000-002::${nt}\r\n${extra}\r\n`;

test("an SSDP announcement gives the device, its type and how long it counts", () => {
  assert.deepEqual(parseSsdpNotify(notify("ssdp:alive", "urn:schemas-upnp-org:device:MediaRenderer:1")), {
    alive: true,
    udn: "uuid:GMediaRender-1_0-000-000-002",
    nt: "urn:schemas-upnp-org:device:MediaRenderer:1",
    location: "http://192.168.1.17:49494/description.xml",
    maxAgeS: 1800,
  });
  const gone = parseSsdpNotify(notify("ssdp:byebye", "upnp:rootdevice"));
  assert.equal(gone?.alive, false);
  assert.equal(gone?.location, undefined);
  // an answer to a search, or a search itself, is no announcement
  assert.equal(parseSsdpNotify("HTTP/1.1 200 OK\r\nLOCATION: http://x/\r\n\r\n"), undefined);
  assert.equal(parseSsdpNotify("M-SEARCH * HTTP/1.1\r\nST: ssdp:all\r\n\r\n"), undefined);
});

test("an announced renderer counts until it leaves or its max-age runs out", (t) => {
  forgetAnnouncements();
  t.after(forgetAnnouncements);
  const renderer = (nts: string) => parseSsdpNotify(notify(nts, "urn:schemas-upnp-org:device:MediaRenderer:1"))!;
  // the other types it announces, and other devices such as a router, don't count
  assert.equal(rememberAnnouncement(parseSsdpNotify(notify("ssdp:alive", "upnp:rootdevice"))!, 0), false);
  assert.deepEqual(announcedLocations(0), []);
  // new: a change
  assert.equal(rememberAnnouncement(renderer("ssdp:alive"), 0), true);
  // the same again: none
  assert.equal(rememberAnnouncement(renderer("ssdp:alive"), 1000), false);
  assert.deepEqual(announcedLocations(1000), ["http://192.168.1.17:49494/description.xml"]);
  // 30 minutes after the last one, it no longer counts
  assert.deepEqual(announcedLocations(1000 + 1800 * 1000), []);
  rememberAnnouncement(renderer("ssdp:alive"), 0);
  assert.equal(rememberAnnouncement(renderer("ssdp:byebye"), 10), true);
  assert.deepEqual(announcedLocations(10), []);
});

test("a device that announces itself starts a round of discovery", async () => {
  let rounds = 0;
  let announce = () => {};
  let watching = true;
  const service = new PlaybackService({
    discover: async () => {
      rounds++;
      return [];
    },
    watch: (changed) => {
      announce = changed;
      return () => (watching = false);
    },
  });
  service.start(60_000);
  await service.discover();
  assert.equal(rounds, 1);
  announce();
  await service.discover();
  assert.equal(rounds, 2);
  // one while a round runs comes right after it
  const running = service.discover();
  announce();
  await running;
  await sleep(10);
  assert.equal(rounds, 4);
  service.stop();
  assert.equal(watching, false);
});
