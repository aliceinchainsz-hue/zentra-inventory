param([Parameter(Mandatory=$true)][string]$Directory)
$ErrorActionPreference='Stop'
if(Test-Path -LiteralPath $Directory){throw 'NEW_SYNTHETIC_CERTIFICATE_DIRECTORY_REQUIRED'}
New-Item -ItemType Directory -Path $Directory|Out-Null
$rsa=[Security.Cryptography.RSA]::Create(2048)
try{
 $request=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
 $san=[Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new();$san.AddDnsName('localhost');$san.AddIpAddress([Net.IPAddress]::Loopback);$request.CertificateExtensions.Add($san.Build())
 $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
 $cert=$request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddDays(1))
 try{[IO.File]::WriteAllText((Join-Path $Directory 'cert.pem'),[Security.Cryptography.PemEncoding]::WriteString('CERTIFICATE',$cert.RawData));[IO.File]::WriteAllText((Join-Path $Directory 'key.pem'),$rsa.ExportPkcs8PrivateKeyPem())}finally{$cert.Dispose()}
}finally{$rsa.Dispose()}
Write-Output 'EPHEMERAL_CERTIFICATE_CREATED_NO_TRUST_STORE_CHANGE'
