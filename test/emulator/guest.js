// The application "inside the MicroVM" for the emulator tests: AWS Emulator builds a MicroVM image
// from this file and runs it as the guest. It reports what it received so the tests can check what
// hatch forwarded.
const http = require("http");

let hits = 0;
http
  .createServer((req, res) => {
    hits++;
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      res.writeHead(req.url === "/missing" ? 404 : 200, {
        "Content-Type": "application/json",
        "X-Guest": "hatch-emulator-test",
      });
      res.end(JSON.stringify({ method: req.method, url: req.url, hits, body, headers: req.headers }));
    });
  })
  .listen(8080);
