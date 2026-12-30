// Makes one entry for the FIELD_USERS environment variable (field app sign-in).
//
//   node scripts/make-field-user.js <email> <name>
//   node scripts/make-field-user.js --role sales <email> <name>     (a sales rep: sees the Sales Desk only)
//   node scripts/make-field-user.js --role admin <email> <name>     (sees both the field app and the Sales Desk)
//
// Asks for the password without showing it, then prints the entry. The
// password itself is never stored: only a salted scrypt hash.
const crypto = require("crypto");
const readline = require("readline");
const { hashPassword } = require("../field");

const args = process.argv.slice(2);
const roleAt = args.indexOf("--role");
const role = roleAt >= 0 ? String(args.splice(roleAt, 2)[1] || "").toLowerCase() : "detailer";
const [email, ...nameParts] = args;
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !["detailer", "sales", "admin"].includes(role)) {
  console.error("Usage: node scripts/make-field-user.js [--role detailer|sales|admin] <email> <name>");
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
rl._writeToOutput = (text) => { if (text.includes("Password")) rl.output.write(text); }; // hide typing
rl.question("Password (10+ characters): ", (password) => {
  rl.close();
  process.stdout.write("\n");
  if (password.length < 10) {
    console.error("Use at least 10 characters.");
    process.exit(1);
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const entry = { email: email.toLowerCase(), name: nameParts.join(" "), ...(role === "detailer" ? {} : { role }), salt, hash: hashPassword(password, salt) };
  console.log("Add this object to the FIELD_USERS array (a JSON list) in Railway:\n");
  console.log(JSON.stringify(entry));
  console.log("\nExample with one user:  FIELD_USERS=[" + JSON.stringify(entry) + "]");
  console.log("If FIELD_TOKEN_SECRET isn't set yet, here is a fresh one:\n  " + crypto.randomBytes(32).toString("hex"));
});
