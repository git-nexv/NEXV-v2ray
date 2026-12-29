import AppKit

// Run on an isolated macOS runner. Send one normal OS termination request,
// then check the process itself, not just window visibility.
let bundle = URL(fileURLWithPath: "/Applications/NEXV Ray.app")
let app = try NSWorkspace.shared.launchApplication(at: bundle, options: [], configuration: [:])
guard app.bundleIdentifier == "ir.nexv.rayclient" else { fatalError("Unexpected app") }
let pid = app.processIdentifier
let readyDeadline = Date().addingTimeInterval(30)
while !app.isFinishedLaunching && Date() < readyDeadline && !app.isTerminated {
    RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
RunLoop.current.run(until: Date().addingTimeInterval(3))
guard app.isFinishedLaunching && !app.isTerminated else { fatalError("App did not launch") }
let start = Date()
let accepted = app.terminate()
FileHandle.standardError.write(Data("Native Quit request accepted: \(accepted)\n".utf8))
while kill(pid, 0) == 0 && Date().timeIntervalSince(start) < 12 {
    RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
guard kill(pid, 0) == -1 && errno == ESRCH else { fputs("App still running after Quit\n", stderr); exit(1) }
print("App exited after one native Quit in \(Date().timeIntervalSince(start)) seconds")
RunLoop.current.run(until: Date().addingTimeInterval(2))
guard NSRunningApplication.runningApplications(withBundleIdentifier: "ir.nexv.rayclient").isEmpty
    else { fatalError("App reopened after Quit") }
