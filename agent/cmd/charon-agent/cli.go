package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"text/tabwriter"
	"time"

	"golang.org/x/term"

	"github.com/charon/agent/internal/firewall"
	"github.com/charon/agent/internal/ipc"
	"github.com/charon/agent/internal/transport"
)

// The CLI is a thin client of the running service (internal/ipc). It holds no
// credential of its own: everything it prints comes from the service, which
// is the only process that talks to the Charon server.

func usage() {
	fmt.Fprint(os.Stderr, `Charon Agent `+version+`

Usage:
  charon-agent [-conf <path>]        run the agent service
  charon-agent status [-json]        enrollment, connection and bound user
  charon-agent tags [-json]          ZTNA tags on this host, and why        (admin)
  charon-agent policies [-json]      segmentation policies for this host    (admin)
  charon-agent firewall show [-json] [-raw] [-all]
                                     the host firewall, read-only           (admin)
  charon-agent firewall diff [-json] what Charon would enforce vs what is
                                     installed                              (admin)
  charon-agent firewall disable      stop enforcing on this host and remove
                                     Charon's rules — works offline         (admin)
  charon-agent firewall enable       resume enforcement                     (admin)
  charon-agent firewall clear        remove Charon's table without the
                                     service (for uninstall)                (root)
  charon-agent login                 sign in and bind your user to this device
  charon-agent logout                clear the user binding
  charon-agent version               print the agent version

Commands marked (admin) need root on Linux/macOS or an elevated prompt on Windows.
`)
}

// runCLI dispatches one command and returns the process exit code.
func runCLI(cmd string, args []string) int {
	var err error
	switch cmd {
	case "status":
		err = cliStatus(args)
	case "tags":
		err = cliState(cmdTags, args)
	case "policies":
		err = cliState(cmdPolicies, args)
	case "firewall":
		err = cliFirewall(args)
	case "login":
		err = cliLogin(args)
	case "logout":
		err = cliLogout(args)
	case "version":
		fmt.Println(version)
		return 0
	case "help":
		usage()
		return 0
	default:
		fmt.Fprintf(os.Stderr, "charon-agent: unknown command %q\n\n", cmd)
		usage()
		return 2
	}
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		fmt.Fprintln(os.Stderr, "charon-agent: "+err.Error())
		return 1
	}
	return 0
}

// call sends one request and decodes the answer into out. Admin commands go
// to the admin endpoint; when the operating system refuses the caller there,
// the error says what to do about it.
func call(cmd string, args map[string]string, out any) error {
	level := ipc.User
	if adminCommands[cmd] {
		level = ipc.Admin
	}
	resp, err := ipc.Call(level, &ipc.Request{Cmd: cmd, Args: args})
	if err != nil {
		if errors.Is(err, ipc.ErrDenied) {
			return fmt.Errorf("`%s` needs administrator rights — run it with sudo, or from an elevated prompt on Windows", cmd)
		}
		return err
	}
	if out == nil || len(resp.Data) == 0 {
		return nil
	}
	return json.Unmarshal(resp.Data, out)
}

func jsonFlagSet(name string) (*flag.FlagSet, *bool) {
	fs := flag.NewFlagSet("charon-agent "+name, flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "print machine-readable JSON")
	return fs, asJSON
}

func printJSON(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func newTable() *tabwriter.Writer {
	return tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
}

// localTime renders an RFC 3339 instant in the reader's zone, or "-" when unset.
func localTime(s string) string {
	if s == "" {
		return "-"
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return s
	}
	return t.Local().Format("2006-01-02 15:04:05")
}

func orDash(s string) string {
	if strings.TrimSpace(s) == "" {
		return "-"
	}
	return s
}

// ─── status ────────────────────────────────────────────────────────────

func cliStatus(args []string) error {
	fs, asJSON := jsonFlagSet("status")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var st statusReply
	if err := call(cmdStatus, nil, &st); err != nil {
		return err
	}
	if *asJSON {
		return printJSON(&st)
	}
	conn := "disconnected"
	if st.Connected {
		conn = "connected"
	}
	w := newTable()
	fmt.Fprintf(w, "Agent version\t%s\n", st.Version)
	fmt.Fprintf(w, "Server\t%s\n", orDash(st.ServerURL))
	fmt.Fprintf(w, "Endpoint ID\t%s\n", orDash(st.EndpointID))
	fmt.Fprintf(w, "Connection\t%s\n", conn)
	fmt.Fprintf(w, "Last heartbeat\t%s\n", localTime(st.LastHeartbeat))
	if st.LastHeartbeatError != "" {
		fmt.Fprintf(w, "Heartbeat error\t%s\n", st.LastHeartbeatError)
	}
	managed := "nothing detected"
	if len(st.ManagedBy) > 0 {
		managed = strings.Join(st.ManagedBy, ", ")
	}
	fmt.Fprintf(w, "Device kind\t%s\n", orDash(st.DeviceKind))
	if st.Domain != "" {
		fmt.Fprintf(w, "Domain\t%s\n", st.Domain)
	}
	fmt.Fprintf(w, "Managed by\t%s\n", managed)
	fmt.Fprintf(w, "Sign-in mode\t%s\n", orDash(st.AuthMode))
	fmt.Fprintf(w, "Bound user\t%s\n", orDash(st.BoundUser))
	enforcement := orDash(st.HostEnforcementMode)
	if st.EnforcementStatus != "" {
		enforcement += " (" + strings.ReplaceAll(st.EnforcementStatus, "_", " ") + ")"
	}
	fmt.Fprintf(w, "Host enforcement\t%s\n", enforcement)
	fmt.Fprintf(w, "Tags / policies\t%d / %d  (as of %s)\n", st.TagCount, st.PolicyCount, localTime(st.StateFetchedAt))
	fmt.Fprintf(w, "Pinned certificates\t%d\n", st.PinCount)
	return w.Flush()
}

// ─── tags / policies ───────────────────────────────────────────────────

func cliState(cmd string, args []string) error {
	fs, asJSON := jsonFlagSet(cmd)
	if err := fs.Parse(args); err != nil {
		return err
	}
	var st stateReply
	if err := call(cmd, nil, &st); err != nil {
		return err
	}
	if *asJSON {
		if cmd == cmdTags {
			return printJSON(map[string]any{"fetchedAt": st.FetchedAt, "stale": st.Stale, "tags": st.Tags})
		}
		return printJSON(map[string]any{
			"fetchedAt": st.FetchedAt, "stale": st.Stale,
			"hostEnforcementMode": st.HostEnforcementMode, "policies": st.Policies,
		})
	}
	if st.FetchedAt == "" {
		fmt.Println("No state received from the Charon server yet.")
		return nil
	}
	if cmd == cmdTags {
		printTags(st.Tags)
	} else {
		printPolicies(st.Policies, st.HostEnforcementMode)
	}
	if st.Stale {
		fmt.Printf("\nThe Charon server could not be reached — showing what it sent at %s.\n", localTime(st.FetchedAt))
	}
	return nil
}

func printTags(tags []transport.StateTag) {
	if len(tags) == 0 {
		fmt.Println("This host has no ZTNA tags.")
		return
	}
	sort.Slice(tags, func(i, j int) bool { return tags[i].Name < tags[j].Name })
	w := newTable()
	fmt.Fprintln(w, "TAG\tWHY")
	for _, t := range tags {
		fmt.Fprintf(w, "%s\t%s\n", t.Name, orDash(strings.Join(t.Reasons, "; ")))
	}
	w.Flush()
}

func printPolicies(policies []transport.StatePolicy, mode string) {
	if len(policies) == 0 {
		fmt.Println("No segmentation policy applies to this host.")
		return
	}
	sort.SliceStable(policies, func(i, j int) bool {
		if policies[i].Priority != policies[j].Priority {
			return policies[i].Priority < policies[j].Priority
		}
		return policies[i].Name < policies[j].Name
	})
	w := newTable()
	fmt.Fprintln(w, "PRIORITY\tPOLICY\tACTION\tSOURCE\tDESTINATION\tSERVICES\tTHIS HOST IS\tAPPLIES ON")
	for _, p := range policies {
		fmt.Fprintf(w, "%d\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
			p.Priority, p.Name, p.Action, anyTag(p.SrcTag), anyTag(p.DstTag),
			serviceList(p.Services), p.Role, p.Targets)
	}
	w.Flush()
	switch mode {
	case "enforce":
		fmt.Println("\nHost enforcement mode: enforce")
	default:
		fmt.Println("\nHost enforcement mode: monitor — policies are reported, not applied to this host's firewall.")
	}
}

func anyTag(s string) string {
	if s == "" {
		return "any"
	}
	return s
}

func serviceList(svcs []transport.StateService) string {
	if len(svcs) == 0 {
		return "any"
	}
	parts := make([]string, 0, len(svcs))
	for _, s := range svcs {
		switch {
		case s.Ports != "":
			parts = append(parts, fmt.Sprintf("%s (%s/%s)", s.Name, s.Protocol, s.Ports))
		default:
			parts = append(parts, fmt.Sprintf("%s (%s)", s.Name, s.Protocol))
		}
	}
	return strings.Join(parts, ", ")
}

// ─── firewall ──────────────────────────────────────────────────────────

func cliFirewall(args []string) error {
	if len(args) > 0 {
		switch args[0] {
		case "diff":
			return cliFirewallDiff(args[1:])
		case "disable":
			return cliFirewallHold(cmdFwDisable)
		case "enable":
			return cliFirewallHold(cmdFwEnable)
		case "clear":
			return cliFirewallClear()
		}
	}
	if len(args) == 0 || args[0] != "show" {
		return errors.New("usage: charon-agent firewall show | diff | disable | enable | clear")
	}
	fs, asJSON := jsonFlagSet("firewall show")
	raw := fs.Bool("raw", false, "Linux: print the full `nft list ruleset` text")
	all := fs.Bool("all", false, "list everything: disabled rules (Windows), empty helper chains (Linux)")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	var inv firewall.Inventory
	if err := call(cmdFirewall, nil, &inv); err != nil {
		return err
	}
	if *asJSON {
		return printJSON(&inv)
	}
	printFirewall(os.Stdout, &inv, *raw, *all)
	return nil
}

func printFirewall(out io.Writer, inv *firewall.Inventory, raw, all bool) {
	state := "unknown"
	if inv.Enabled != nil {
		state = "off"
		if *inv.Enabled {
			state = "on"
		}
	}
	fmt.Fprintf(out, "Backend: %s", inv.Backend)
	if inv.Frontend != "" {
		fmt.Fprintf(out, " (managed by %s)", inv.Frontend)
	}
	fmt.Fprintf(out, "\nFiltering inbound traffic: %s\n", state)
	fmt.Fprintf(out, "Rules: %d total, %d owned by Charon\n", inv.RuleCount, inv.OwnedRuleCount)
	if inv.OwnedRuleCount > 0 {
		fmt.Fprintln(out, "Charon's rules can only restrict: a drop there is final, an accept still passes through the host's own rules.")
	}

	if len(inv.Profiles) > 0 {
		fmt.Fprintln(out)
		w := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(w, "PROFILE\tENABLED\tACTIVE\tDEFAULT IN\tDEFAULT OUT")
		for _, p := range inv.Profiles {
			fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", p.Name, yesNo(p.Enabled), yesNo(p.Active), p.DefaultInbound, p.DefaultOutbound)
		}
		w.Flush()
	}

	emptyChains := 0
	if len(inv.Tables) > 0 {
		fmt.Fprintln(out)
		w := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(w, "TABLE\tCHAIN\tHOOK\tPOLICY\tRULES\tOWNER")
		for _, t := range inv.Tables {
			owner := "host"
			if t.Owned {
				owner = "charon"
			}
			if len(t.Chains) == 0 {
				fmt.Fprintf(w, "%s %s\t-\t-\t-\t0\t%s\n", t.Family, t.Name, owner)
			}
			for _, c := range t.Chains {
				// firewalld creates dozens of empty helper chains; an empty
				// chain that is not hooked filters nothing, so it is noise
				// unless everything was asked for.
				if c.Rules == 0 && c.Hook == "" && !all {
					emptyChains++
					continue
				}
				fmt.Fprintf(w, "%s %s\t%s\t%s\t%s\t%d\t%s\n", t.Family, t.Name, c.Name, orDash(c.Hook), orDash(c.Policy), c.Rules, owner)
			}
		}
		w.Flush()
		if emptyChains > 0 {
			fmt.Fprintf(out, "\n%d empty helper chain(s) hidden — add -all to list them.\n", emptyChains)
		}
	}

	if len(inv.Rules) > 0 {
		fmt.Fprintln(out)
		w := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(w, "DIR\tACTION\tPROTO\tLOCAL PORTS\tREMOTE ADDRESSES\tPROFILES\tOWNER\tRULE")
		shown, hidden := 0, 0
		for _, r := range inv.Rules {
			if !r.Enabled && !all {
				hidden++
				continue
			}
			shown++
			owner := "host"
			if r.Owned {
				owner = "charon"
			}
			name := r.Name
			if !r.Enabled {
				name += " (disabled)"
			}
			fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
				r.Direction, r.Action, orDash(r.Protocol), clip(orDash(r.LocalPorts), 24),
				clip(orDash(r.RemoteAddrs), 32), orDash(r.Profiles), owner, name)
		}
		w.Flush()
		if hidden > 0 {
			fmt.Fprintf(out, "\n%d enabled rule(s) shown; %d disabled rule(s) hidden — add -all to list them.\n", shown, hidden)
		}
	}

	if raw && inv.Raw != "" {
		fmt.Fprintf(out, "\n%s\n", strings.TrimRight(inv.Raw, "\n"))
	} else if inv.Raw != "" {
		fmt.Fprintln(out, "\nAdd -raw for the full ruleset text.")
	}
	for _, n := range inv.Notes {
		fmt.Fprintf(out, "\nNote: %s\n", n)
	}
}

func yesNo(b bool) string {
	if b {
		return "yes"
	}
	return "no"
}

func clip(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max-1]) + "…"
}

func cliFirewallDiff(args []string) error {
	fs, asJSON := jsonFlagSet("firewall diff")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var d diffReply
	if err := call(cmdFwDiff, nil, &d); err != nil {
		return err
	}
	if *asJSON {
		return printJSON(&d)
	}
	printFirewallDiff(os.Stdout, &d)
	return nil
}

func printFirewallDiff(out io.Writer, d *diffReply) {
	fmt.Fprintf(out, "Mode: %s", d.Mode)
	if d.Status != "" {
		fmt.Fprintf(out, "   Status: %s", strings.ReplaceAll(d.Status, "_", " "))
	}
	fmt.Fprintf(out, "   Backend: %s\n", d.Backend)
	if d.Held {
		fmt.Fprintln(out, "Enforcement is HELD on this host — `charon-agent firewall enable` resumes it.")
	}
	if !d.Supported {
		fmt.Fprintln(out, "This platform cannot enforce yet: the plan below is what a Linux host would install.")
	}
	if d.Detail != "" {
		fmt.Fprintf(out, "%s\n", d.Detail)
	}
	if d.PlanError != "" {
		fmt.Fprintf(out, "\nThe policies could not be compiled, so nothing would be applied:\n  %s\n", d.PlanError)
		return
	}
	if d.Planned == nil {
		return
	}

	fmt.Fprintf(out, "\nPlanned — table inet %s, chain %s (hook input, priority %d, policy accept):\n",
		firewall.TableName, firewall.ChainName, firewall.ChainPriority)
	for i, line := range d.Rules {
		fmt.Fprintf(out, "  %3d  %s\n", i+1, line)
	}
	if len(d.Planned.Sets) > 0 {
		fmt.Fprintln(out)
		w := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(w, "SET\tFAMILY\tHOLDS\tADDRESSES")
		for _, s := range d.Planned.Sets {
			holds := "always-allowed sources"
			if s.Tag != "" {
				holds = "tag " + s.Tag
			}
			fmt.Fprintf(w, "%s\t%s\t%s\t%d\n", s.Name, s.Family, holds, s.Elements())
		}
		w.Flush()
	}
	if d.Planned.Skipped > 0 {
		fmt.Fprintf(out, "\n%d invalid address(es) from the server were left out.\n", d.Planned.Skipped)
	}
	if d.Planned.Ignored > 0 {
		fmt.Fprintf(out, "%d polic(ies) are not enforced here (this host is their source, or they target Fortinet only).\n", d.Planned.Ignored)
	}

	fmt.Fprintln(out)
	switch {
	case d.Installed == nil:
		fmt.Fprintln(out, "Installed: could not be read.")
	case !d.Installed.Present:
		fmt.Fprintln(out, "Installed: nothing — Charon has no table on this host.")
	case d.InSync:
		fmt.Fprintf(out, "Installed: %d rule(s), %d set(s) — matches the plan.\n", d.Installed.Rules, d.Installed.Sets)
	default:
		fmt.Fprintf(out, "Installed: %d rule(s), %d set(s) — DIFFERS from the plan.\n", d.Installed.Rules, d.Installed.Sets)
	}
	fmt.Fprintln(out, "Charon's rules can only restrict: a drop there is final, an accept still passes through the host's own rules.")
}

func cliFirewallHold(cmd string) error {
	var r enforcementReply
	if err := call(cmd, nil, &r); err != nil {
		return err
	}
	if cmd == cmdFwDisable {
		fmt.Println("Enforcement is held on this host and Charon's firewall table is removed.")
		fmt.Println("It stays off across restarts and policy changes until you run `charon-agent firewall enable`.")
		return nil
	}
	fmt.Printf("Enforcement resumed — mode %s, status %s.\n", r.Mode, strings.ReplaceAll(r.Status, "_", " "))
	if r.Detail != "" {
		fmt.Println(r.Detail)
	}
	return nil
}

// cliFirewallClear removes Charon's table directly, with no service — what
// the uninstall script runs after stopping the agent. It does not set a
// hold: a running agent in enforce mode would put the table back.
func cliFirewallClear() error {
	applier := firewall.NewApplier()
	if !applier.Supported() {
		fmt.Println("Nothing to clear: this platform has no Charon firewall table.")
		return nil
	}
	before, _ := applier.Installed()
	if err := applier.Remove(); err != nil {
		return fmt.Errorf("%w (this needs root)", err)
	}
	if before != nil && !before.Present {
		fmt.Printf("No table inet %s to remove.\n", firewall.TableName)
		return nil
	}
	fmt.Printf("Removed table inet %s.\n", firewall.TableName)
	fmt.Println("A running agent in enforce mode installs it again on its next policy change; use `charon-agent firewall disable` to keep it off.")
	return nil
}

// ─── login / logout ────────────────────────────────────────────────────

func cliLogin(args []string) error {
	fs := flag.NewFlagSet("charon-agent login", flag.ContinueOnError)
	user := fs.String("user", "", "username (prompted when omitted)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var mode loginModeReply
	if err := call(cmdLoginMode, nil, &mode); err != nil {
		return err
	}
	if mode.AuthMode == "local" {
		return loginLocal(*user)
	}
	return loginBrowser(mode.AuthMode)
}

func loginLocal(username string) error {
	in := bufio.NewReader(os.Stdin)
	if username == "" {
		fmt.Print("Username: ")
		line, err := in.ReadString('\n')
		if err != nil && line == "" {
			return errors.New("no username given")
		}
		username = strings.TrimSpace(line)
	}
	if username == "" {
		return errors.New("no username given")
	}
	password, err := readSecret("Password: ", in)
	if err != nil {
		return err
	}
	creds := map[string]string{"username": username, "password": password}
	var resp transport.LoginResponse
	if err := call(cmdLogin, creds, &resp); err != nil {
		return err
	}
	if resp.MFARequired {
		fmt.Print("Authenticator code: ")
		line, _ := in.ReadString('\n')
		creds["totp"] = strings.TrimSpace(line)
		if creds["totp"] == "" {
			return errors.New("no authenticator code given")
		}
		resp = transport.LoginResponse{}
		if err := call(cmdLogin, creds, &resp); err != nil {
			return err
		}
	}
	if !resp.OK {
		return errors.New("sign-in was not accepted")
	}
	fmt.Printf("Signed in — %s is now bound to this device.\n", resp.User)
	return nil
}

// readSecret reads without echo when stdin is a terminal, and falls back to
// a plain line read when it is piped (automation, tests).
func readSecret(prompt string, in *bufio.Reader) (string, error) {
	fmt.Print(prompt)
	fd := int(os.Stdin.Fd())
	if term.IsTerminal(fd) {
		buf, err := term.ReadPassword(fd)
		fmt.Println()
		if err != nil {
			return "", fmt.Errorf("read password: %w", err)
		}
		return string(buf), nil
	}
	line, err := in.ReadString('\n')
	if err != nil && line == "" {
		return "", errors.New("no password given")
	}
	return strings.TrimRight(line, "\r\n"), nil
}

// loginBrowser runs the SAML / OIDC flow: the server hands back a short-lived
// link, the person signs in with their identity provider in any browser, and
// the agent polls until the server reports the binding.
func loginBrowser(mode string) error {
	var start transport.LoginStartResponse
	if err := call(cmdLoginStart, nil, &start); err != nil {
		return err
	}
	fmt.Printf("Sign-in for this device uses %s.\n\nOpen this link in a browser and sign in:\n\n  %s\n\n", strings.ToUpper(mode), start.URL)
	if start.UserCode != "" {
		fmt.Printf("Check that the browser shows this code before you sign in:  %s\n\n", start.UserCode)
	}
	fmt.Println("Waiting for sign-in to complete (Ctrl+C to cancel)…")

	every := time.Duration(start.PollIntervalSec) * time.Second
	if every < 2*time.Second {
		every = 3 * time.Second
	}
	deadline := time.Now().Add(time.Duration(start.ExpiresInSec) * time.Second)
	if start.ExpiresInSec <= 0 {
		deadline = time.Now().Add(10 * time.Minute)
	}
	for time.Now().Before(deadline) {
		time.Sleep(every)
		var poll transport.LoginPollResponse
		if err := call(cmdLoginPoll, map[string]string{"code": start.Code}, &poll); err != nil {
			return err
		}
		switch poll.Status {
		case "bound":
			fmt.Printf("Signed in — %s is now bound to this device.\n", poll.User)
			return nil
		case "expired":
			return errors.New("the sign-in link expired — run `charon-agent login` again")
		}
	}
	return errors.New("the sign-in link expired — run `charon-agent login` again")
}

func cliLogout(args []string) error {
	fs := flag.NewFlagSet("charon-agent logout", flag.ContinueOnError)
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := call(cmdLogout, nil, nil); err != nil {
		return err
	}
	fmt.Println("Signed out — no user is bound to this device.")
	return nil
}
