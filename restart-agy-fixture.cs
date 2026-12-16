using System;
using System.IO;
using System.Text;
using System.Threading;

// Local test fixture. Records argv and stays in the pane; never runs a model.
static class FakeAgy {
    static void Main(string[] args) {
        string root = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "receipts");
        if (!Directory.Exists(root)) Environment.Exit(2);
        string file = Path.Combine(root, System.Diagnostics.Process.GetCurrentProcess().Id + ".txt");
        File.WriteAllLines(file, args, new UTF8Encoding(false));
        Console.WriteLine("TEST ONLY fake agy ready");
        Thread.Sleep(Timeout.Infinite);
    }
}
