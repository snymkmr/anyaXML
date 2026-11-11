using System;
using System.Diagnostics;
using System.IO;

namespace AnyaXml
{
    // Wraps an input stream and prints how much of it has been read, as lines of the form
    // "ANYXML_PROGRESS<TAB>phase<TAB>percent" on standard output. The extension reads these
    // lines to drive its progress bar. Because progress follows the bytes the parser has
    // consumed, it works for every pass (validate, format, minify) without changing them.
    public sealed class ProgressStream : Stream
    {
        const long MinimumReportIntervalMs = 200;

        readonly Stream inner;
        readonly string phase;
        readonly long length;
        readonly Stopwatch clock = Stopwatch.StartNew();
        int lastPercent = -1;
        long lastReportMs;

        public ProgressStream(Stream inner, string phase)
        {
            this.inner = inner;
            this.phase = phase;
            length = inner.CanSeek ? inner.Length : 0;
            Report(0);
        }

        public static ProgressStream OpenRead(string path, string phase)
        {
            return new ProgressStream(
                new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536),
                phase);
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            int read = inner.Read(buffer, offset, count);
            Update(read == 0);
            return read;
        }

        void Update(bool atEnd)
        {
            int percent = atEnd || length <= 0
                ? 100
                : (int)Math.Min(100L, inner.Position * 100L / length);
            if (percent <= lastPercent) return;
            if (percent < 100 && clock.ElapsedMilliseconds - lastReportMs < MinimumReportIntervalMs) return;
            Report(percent);
        }

        void Report(int percent)
        {
            lastPercent = percent;
            lastReportMs = clock.ElapsedMilliseconds;
            Console.Out.WriteLine("ANYXML_PROGRESS\t" + phase + "\t" + percent);
            Console.Out.Flush();
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return false; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return length; } }

        public override long Position
        {
            get { return inner.Position; }
            set { throw new NotSupportedException(); }
        }

        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }

        protected override void Dispose(bool disposing)
        {
            if (disposing) inner.Dispose();
            base.Dispose(disposing);
        }
    }
}
